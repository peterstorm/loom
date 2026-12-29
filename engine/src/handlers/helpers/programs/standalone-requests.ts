/**
 * Standalone review request issuance and recovery: the frozen-scope source
 * section, the per-role attempt-1/attempt-2 Context Packets, the durable
 * initial batch and per-slot attempt-2 retry publications, and the replayed
 * result publication check.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { match } from 'ts-pattern';
import { reproveStandaloneSuccessorReviewerContext } from '../../../core/standalone-successor-reviewer';
import {
  AGENT_REQUIRED_SKILLS,
  baseIdentity,
  canonicalStructuralEquals,
  parseEffectId,
  parseIssuedSpawnRequest,
  parseRequestId,
  slotRestarts,
  type AgentRequestAuthority,
  type EffectId,
  type PublicationAuthorityResolver,
  type SpawnRequest,
} from '../../../core/orchestration-contract';
import { serializeAdjudicatedStandaloneReview } from '../../../core/standalone-review-records';
import {
  selectStandaloneReviewers, standaloneReviewProfile, type StandaloneReviewKind, type StandaloneReviewMetadata, type StandaloneReviewProfile, type StandaloneReviewerRole, type StandaloneScopeSafety,
} from '../../../core/standalone-review-scope';
import { PLAN_DESIGN_LENS_SECTION } from '../../../core/plan-design-review';
import { type FrozenStandaloneReviewAuthority } from '../../../core/standalone-review-model';
import { safeIoCause } from '../../../core/safe-io-cause';
import { buildContextPacket, buildReviewerContextPacket, encodeByteSection, type ByteSection, type ContextPacket } from '../../../core/context-packets';
import { failure, success, type DomainResult } from '../../../core/orchestration-contract/identity';
import { exactUtf8, frozenSourceFile, type FrozenSourceFile } from '../../../core/frozen-source-file';
import { renderStandaloneFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION } from '../../../core/standalone-frozen-source';
import { standaloneRequestProtocol, type StandaloneReviewerProtocolDescriptor } from '../../../core/reviewer-contract';
import type { StandaloneDoneState } from '../../../core/standalone-review';
import { spawnGit, type GitSpawn } from '../../../utils/git-execution-policy';
import { readRunBytesNoFollow } from '../../../utils/no-follow-fs';
import type { CanonicalRepositoryRoot } from '../../../utils/workspace-digest';
import { readRepositoryLeafNoFollow } from '../../../orchestration/repository-leaf';
import type { RunDirHandle } from '../../../orchestration/run-directory-handle';
import type { RegisteredReviewProgram } from './registration';
import { durablePublicationDigest, durableRefutationRequests, requestInput, type DurableRequestRecovery } from './durable-requests';
import { publishReviewInitialBatch } from './request-publication';
import { durableRestartedRequest } from './slot-restart-requests';
import { freezeDiff, STANDALONE_FROZEN_DIFF_SECTION, type FrozenDiff, type FrozenDiffSide } from '../../../core/standalone-read-coverage';
import { changedPathUnion } from '../../../core/scope-classification';
import { importsAmong, type ImportingFile } from '../../../core/change-imports';
import { CROSSING_IMPORTS_SECTION, partOfChange, renderCrossingImports, type PartOfChange } from '../../../core/crossing-imports';
import { describeCause } from '../../../utils/describe-cause';
import { remembered } from '../../../core/remembered';
import { baselineBlob, filesAt, isFileDeletedSince, isSubmodule, reviewBaseline, type CanonicalChangedPaths, type DerivedChangedPaths } from './changed-paths';
import { gitAt } from './observed-branch';
import type { ProgramParse } from './program-result';

type FrozenScopeSafety = readonly Readonly<{ path: string; status: StandaloneScopeSafety["status"] }>[];
/** What the review's authority records of each frozen file: read, or absent. */
const scopeSafetyOf = (files: readonly FrozenSourceFile[]): FrozenScopeSafety =>
  Object.freeze(files.map(({ path, kind }) => Object.freeze({ path, status: kind === "absent" ? "absent" : "safe" })));

export function standaloneRequestId(runId: string, role: string, attempt: 1 | 2): string {
  return `request:${createHash("sha256").update(`${runId}\u0000${role}\u0000${attempt}`).digest("hex")}`;
}

/** A directory at `path` as a review freezes it: the deletion of the file it replaced since the baseline, or why it is not one. */
function replacedFile(path: string, start: StandaloneReadCoverageStart | undefined, spawn: GitSpawn): DomainResult<FrozenSourceFile, string> {
  if (isSubmodule(path, spawn)) return failure("it is a submodule");
  return start?.obligation === "baseline-diff" && isFileDeletedSince(start.baselineRevision, path, spawn)
    ? success(frozenSourceFile(path, null))
    : failure("it is a directory");
}

/**
 * One scoped file as a review freezes it, or why no review can read it,
 * phrased to follow the path. It is read beneath `root`, by default the
 * working directory. A directory that took a deleted file's place holds that
 * file no more, so the file is absent (loom#502). Any other directory is
 * refused, and so is a submodule: they would show a reviewer nothing.
 */
export function frozenScopeFile(path: string, start?: StandaloneReadCoverageStart, root?: CanonicalRepositoryRoot): DomainResult<FrozenSourceFile, string> {
  const leaf = readRepositoryLeafNoFollow(root ?? "", path);
  if (!leaf.ok) return leaf;
  return match(leaf.value)
    .with({ kind: "file" }, ({ bytes }) => success(frozenSourceFile(path, bytes)))
    .with({ kind: "absent" }, () => success(frozenSourceFile(path, null)))
    .with({ holds: "directory" }, () => replacedFile(path, start, root === undefined ? spawnGit : gitAt(root)))
    .with({ holds: "symlink" }, () => failure("it is a symlink"))
    .with({ holds: "other" }, () => failure("it is not a regular file"))
    .exhaustive();
}

/** The scope as frozen at start: the exact worktree bytes both the
 *  frozen-source section and the frozen diff derive from. */
export function frozenScopeFiles(scope: readonly string[], start?: StandaloneReadCoverageStart): readonly FrozenSourceFile[] {
  return Object.freeze(scope.map((path) => {
    const file = frozenScopeFile(path, start);
    if (!file.ok) throw new Error(`no review can read ${path}: ${file.error}`);
    return file.value;
  }));
}

export function frozenScopeSection(scope: readonly string[], headRevision: string) {
  return frozenSourceSection(frozenScopeFiles(scope), headRevision);
}

function frozenSourceSection(files: readonly FrozenSourceFile[], headRevision: string) {
  const section = encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, renderStandaloneFrozenSource(headRevision, files));
  if (!section.ok) throw new Error(section.error.message);
  return section.value;
}

/** A base blob, decoded as the frozen files are, so a byte order mark on both sides is no change. */
const decodedSide = (bytes: Uint8Array): FrozenDiffSide => {
  const text = exactUtf8(bytes);
  return text === null ? { kind: "binary" } : { kind: "text", text };
};

/**
 * What a fresh review's frozen diff is taken against. `baseline-diff` diffs
 * each file against its blob at the baseline revision — the same baseline the
 * scope's added-line count measures against. `whole-document` gives no file a
 * base, so every unit of every frozen file is obliged: a plan design review
 * reviews a document, not a change, and a plan already committed at the
 * baseline has an empty diff that would oblige no reading at all.
 */
export type StandaloneReadCoverageStart =
  /** `whole` names files obliged in full although the change left them alone: the operator named them, or a critical is in them. */
  | Readonly<{ obligation: "baseline-diff"; baselineRevision: string; whole: readonly string[] }>
  | Readonly<{ obligation: "whole-document" }>;

/** The `baseRevision` a whole-document frozen diff records: it has no base revision. */
export const WHOLE_DOCUMENT_BASE = "none:whole-document";

/**
 * The read obligation a fresh review of `kind` starts with. The scoped files the
 * change left alone are shown whole: an empty diff would oblige nobody to read
 * one the operator named or a critical is in.
 */
export function standaloneReadCoverageStart(kind: StandaloneReviewKind, changed: DerivedChangedPaths, scope: readonly string[]): StandaloneReadCoverageStart {
  if (standaloneReviewProfile([kind]).readObligation === "whole-document") return Object.freeze({ obligation: "whole-document" });
  const paths = changedPathUnion(changed.authority);
  return Object.freeze({ obligation: "baseline-diff", baselineRevision: reviewBaseline(changed), whole: scope.filter((path) => !paths.includes(path)) });
}

/**
 * The read-coverage obligation of a scope (ADR-0022): each frozen file's diff
 * against the base `start` names. The head side is the exact frozen bytes,
 * never a second worktree read.
 */
export function frozenScopeDiff(files: readonly FrozenSourceFile[], start: StandaloneReadCoverageStart, headRevision: string, spawn: GitSpawn = spawnGit): FrozenDiff {
  return freezeDiff({
    baseRevision: start.obligation === "whole-document" ? WHOLE_DOCUMENT_BASE : start.baselineRevision,
    headRevision,
    files: files.map((file) => {
      const base = start.obligation === "whole-document" || start.whole.includes(file.path) ? null : baselineBlob(start.baselineRevision, file.path, spawn);
      return {
        path: file.path,
        base: base === null ? { kind: "absent" as const } : decodedSide(base),
        head: file.kind === "absent" ? { kind: "absent" as const }
          : file.kind === "text" ? { kind: "text" as const, text: file.content } : { kind: "binary" as const },
      };
    }),
  });
}

/** An engine-issued packet section that tells a reviewer what this review asks. */
export type ReviewLens = Readonly<{ label: string; text: string }>;

function lensSection({ label, text }: ReviewLens): ByteSection {
  const section = encodeByteSection(label, text);
  if (!section.ok) throw new Error(section.error.message);
  return section.value;
}

/** The lens sections of `role`'s packet. A kind whose start prepares its lens never goes out without one. */
function lensSections(lens: StandaloneReviewProfile["lens"], role: StandaloneReviewerRole, prepared: ReviewLens | undefined): readonly ByteSection[] {
  return match(lens)
    .with({ kind: "none" }, () => [])
    .with({ kind: "per-role" }, ({ of }) => {
      const text = of(role);
      return text === null ? [] : [lensSection({ label: PLAN_DESIGN_LENS_SECTION, text })];
    })
    .with({ kind: "prepared-at-start" }, () => {
      if (prepared === undefined) throw new Error("a review of this kind needs the lens its start prepares");
      return [lensSection(prepared)];
    })
    .exhaustive();
}

const unreadable = (detail: string): ImportingFile => ({ kind: "unreadable", failure: { detail } });

/** A frozen file as the import reader reads one. */
const importingFile = (file: FrozenSourceFile): ImportingFile => match(file)
  .with({ kind: "text" }, ({ content }): ImportingFile => ({ kind: "text", text: content }))
  .with({ kind: "absent" }, (): ImportingFile => ({ kind: "absent" }))
  .with({ kind: "binary" }, ({ path }) => unreadable(`${path} is not UTF-8 text`))
  .exhaustive();

/**
 * The imports that leave `part` (ADR-0219), from what the packet is bound to:
 * the frozen bytes of its scope, and every other file, a config too, as
 * `headRevision` has it. The worktree outside the scope is never read.
 */
function crossingImportsSection(part: PartOfChange, files: readonly FrozenSourceFile[], headRevision: string): ByteSection {
  const frozen = new Map(files.map((file) => [file.path, file]));
  const committed = filesAt(headRevision);
  const committedFile = (path: string): ImportingFile => match(committed.read(path))
    .with({ kind: "bytes" }, ({ bytes }) => importingFile(frozenSourceFile(path, bytes)))
    .with({ kind: "absent" }, () => importingFile(frozenSourceFile(path, null)))
    .with({ kind: "refused" }, ({ cause }) => unreadable(`${path} cannot be read: ${describeCause(cause)}`))
    .exhaustive();
  const imports = importsAmong([...part.scope, ...part.outside], {
    holds: (path) => {
      const file = frozen.get(path);
      return file === undefined ? committed.holds(path) : file.kind !== "absent";
    },
    read: remembered((path) => {
      const file = frozen.get(path);
      return file === undefined ? committedFile(path) : importingFile(file);
    }),
  });
  return lensSection({ label: CROSSING_IMPORTS_SECTION, text: renderCrossingImports(part, headRevision, imports) });
}

export function standalonePackets(
  runId: string,
  reviewMetadata: StandaloneReviewMetadata,
  scope: readonly string[],
  /** The change the review is started on: its head revision, and every file it changed, of which the scope may hold a part. */
  change: CanonicalChangedPaths,
  /** The descriptor the review is registered under: its packets are issued under that one. */
  reviewerProtocol: StandaloneReviewerProtocolDescriptor,
  readCoverage?: StandaloneReadCoverageStart,
  /** The lens the start prepared, for a kind whose profile asks for one. */
  preparedLens?: ReviewLens,
): Readonly<{
  contexts: readonly Readonly<{ attempts: readonly [string, string] }>[];
  packets: readonly ContextPacket[];
  /** The frozen read obligation, present exactly when read coverage was requested. */
  frozenDiff: FrozenDiff | null;
  /** Read, or absent: each file of the scope as it was frozen. */
  scopeSafety: FrozenScopeSafety;
}> {
  const reviewers = selectStandaloneReviewers(reviewMetadata);
  const profile = standaloneReviewProfile(reviewMetadata.requestedKinds);
  const headRevision = change.head_revision;
  const files = frozenScopeFiles(scope, readCoverage);
  const sourceSection = frozenSourceSection(files, headRevision);
  const frozenDiff = readCoverage === undefined ? null : frozenScopeDiff(files, readCoverage, headRevision);
  const diffSection = frozenDiff === null ? null : encodeByteSection(STANDALONE_FROZEN_DIFF_SECTION, JSON.stringify(frozenDiff));
  if (diffSection !== null && !diffSection.ok) throw new Error(diffSection.error.message);
  const part = profile.showsCrossingImports ? partOfChange(scope, change) : null;
  const crossingSections = part === null ? [] : [crossingImportsSection(part, files, headRevision)];
  const packets: ContextPacket[] = [];
  const contexts = reviewers.map((role) => {
    const buildAttempt = (attempt: 1 | 2) => {
      // The branded RequestId is minted through its parser, never asserted by
      // a cast: the template can only pass today, and a future template edit
      // that leaves the grammar refuses here instead of minting invalid
      // packet identity (type-design-analyzer-1).
      const requestId = parseRequestId(standaloneRequestId(runId, role, attempt));
      if (!requestId.ok) throw new Error(requestId.error.message);
      const section = encodeByteSection("standalone-review-authority", JSON.stringify({ runId, scope, role, attempt }));
      if (!section.ok) throw new Error(section.error.message);
      const packet = buildReviewerContextPacket({
        requestId: requestId.value,
        role,
        requiredSkill: AGENT_REQUIRED_SKILLS[role] ?? "none",
        fixedContext: Object.freeze([
          section.value,
          sourceSection,
          ...(diffSection === null ? [] : [diffSection.value]),
          ...crossingSections,
          ...lensSections(profile.lens, role, preparedLens),
        ]),
        variableContext: Object.freeze([]),
      }, standaloneRequestProtocol(reviewerProtocol));
      if (!packet.ok) throw new Error(packet.error.message);
      packets.push(packet.value);
      return packet.value.digest;
    };
    // Structural two-tuple: the attempt pair's shape is compiler-proven, not
    // asserted by a cast (type-design-analyzer-1).
    return Object.freeze({ attempts: Object.freeze([buildAttempt(1), buildAttempt(2)] as const) });
  });
  return Object.freeze({ contexts: Object.freeze(contexts), packets: Object.freeze(packets), frozenDiff, scopeSafety: scopeSafetyOf(files) });
}

export function readPublishedStandaloneResult(handle: RunDirHandle, state: StandaloneDoneState, maximumBytes?: number): ProgramParse<StandaloneDoneState> {
  try {
    const receipt = handle.readReceipt(state.publicationReceipt.effectId);
    if (!receipt.ok || !canonicalStructuralEquals(receipt.value, state.publicationReceipt)) {
      return { ok: false, message: "standalone result publication receipt is missing or differs from replay" };
    }
    const bytes = readRunBytesNoFollow(join(handle.runDirectory, "result.json"), maximumBytes);
    if (!bytes.equals(Buffer.from(serializeAdjudicatedStandaloneReview(state.result)))) {
      return { ok: false, message: "published standalone result bytes differ from replay" };
    }
    return { ok: true, value: state };
  } catch (cause) {
    return { ok: false, message: `published standalone result is unavailable (${safeIoCause(cause)})` };
  }
}

/** The effect the review's first batch was published under. A restart leaves it as it was: it hashes the ids the slots began with. */
export function standalonePublicationEffectId(authority: FrozenStandaloneReviewAuthority) {
  return parseEffectId(`effect:standalone-review:${createHash("sha256").update(authority.roster.orderedSlots.map((entry) =>
    baseIdentity(entry.attempts[0].requestId)).join("|")).digest("hex")}`);
}

export function durableRequests(
  handle: RunDirHandle,
  authority: FrozenStandaloneReviewAuthority,
  resolver: PublicationAuthorityResolver,
): DurableRequestRecovery {
  const requests: SpawnRequest[] = [];
  const effectId = standalonePublicationEffectId(authority);
  if (!effectId.ok) return { kind: "corrupt", message: effectId.error.message };
  const publication = durablePublicationDigest(handle, effectId.value);
  if (publication.kind !== "found") return publication;
  for (const [batchIndex, { slotId, attempts: [raw] }] of authority.roster.orderedSlots.entries()) {
    if (slotRestarts(slotId) > 0) {
      const fresh = durableRestartedRequest(handle, raw, resolver);
      if (fresh.kind !== "found") return fresh;
      requests.push(...fresh.requests);
      continue;
    }
    const parsed = parseIssuedSpawnRequest(resolver, {
      ...requestInput(raw),
      issuance: {
        schemaVersion: 1,
        kind: "issued-spawn-request-proof",
        runId: authority.runId,
        effectId: effectId.value,
        publicationDigest: publication.digest,
        batchIndex,
      },
    });
    if (!parsed.ok) return { kind: "corrupt", message: `durable issued request is invalid: ${parsed.error.message}` };
    requests.push(parsed.value);
  }
  return { kind: "found", requests: Object.freeze(requests) };
}

/** The effect label one reviewer slot's attempt-2 retry batch publishes under. */
const standaloneRetryLabel = (slotId: string): string => `standalone-review-retry:${slotId}`;

/**
 * One rejected reviewer slot's attempt-2 recovery identity.
 *
 * The retry batch is published under its own effect label (exactly like the
 * refutation panel's per-slot retry batches), so a crash between the semantic
 * rejection checkpoint and the retry spawn is recovered on the next resume by
 * reading the durable publication receipt — never by re-deriving request
 * authority from prose.
 */
export function standaloneRetryEffectId(slotId: string, requestId: string): ProgramParse<EffectId> {
  const label = standaloneRetryLabel(slotId);
  const parsed = parseEffectId(`effect:${label}:${createHash("sha256").update(requestId).digest("hex")}`);
  return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, message: parsed.error.message };
}

export async function recoverOrPublishStandaloneRetry(
  handle: RunDirHandle,
  authority: FrozenStandaloneReviewAuthority,
  slot: Readonly<{ slotId: string; attempts: readonly [AgentRequestAuthority, AgentRequestAuthority] }>,
  resolver: PublicationAuthorityResolver,
  emissionAuthority: RegisteredReviewProgram,
): Promise<Readonly<{ ok: true; request: SpawnRequest }> | Readonly<{ ok: false; message: string }>> {
  const retryAuthority = slot.attempts[1];
  const retryLabel = standaloneRetryLabel(slot.slotId);
  if (retryAuthority.attempt !== 2 || retryAuthority.program !== "standalone-review") {
    return { ok: false, message: `slot ${slot.slotId} has no canonical standalone attempt-2 authority` };
  }
  const input = requestInput(retryAuthority);

  if (authority.schemaVersion === 3) {
    const packet = handle.readStandaloneSuccessorContext(retryAuthority.contextDigest);
    if (!packet.ok) return { ok: false, message: packet.error.message };
    // Re-proved under the layout it was issued with (ADR-0078), so a Run issued
    // before the assessment roster still recovers its exact retry packet.
    const reproof = reproveStandaloneSuccessorReviewerContext(authority.successor, retryAuthority, packet.value.variableContext, retryAuthority.contextDigest);
    if (reproof.kind === "unbuildable") return { ok: false, message: `successor retry packet could not be rebuilt for re-proof: ${reproof.message}` };
    if (reproof.kind === "differs") return { ok: false, message: "successor retry packet differs from frozen authority" };
    const recovered = durableRefutationRequests(handle, [input], resolver, retryLabel);
    if (recovered.kind === "corrupt") return { ok: false, message: recovered.message };
    if (recovered.kind === "found") return { ok: true, request: recovered.requests[0]! };
    const published = await publishReviewInitialBatch(handle, [input], [packet.value], retryLabel, emissionAuthority);
    return published.ok ? { ok: true, request: published.requests[0]! } : published;
  }
  let packet = handle.readContext(retryAuthority.contextDigest);
  if (!packet.ok) {
    // Runs started before the engine published attempt-2 packets up front need
    // a deterministic fallback: the attempt-2 packet is rebuilt from the
    // PERSISTED attempt-1 packet — the frozen-source section is re-read from
    // the run directory rather than re-derived from worktree bytes, so the
    // digest can never drift — and the rebuild is refused if its digest does
    // not equal the digest the roster froze at start.
    const attemptOne = handle.readContext(slot.attempts[0].contextDigest);
    if (!attemptOne.ok) return { ok: false, message: attemptOne.error.message };
    const frozenSource = attemptOne.value.fixedContext.find((section) => section.label === STANDALONE_FROZEN_SOURCE_SECTION);
    if (frozenSource === undefined) {
      return { ok: false, message: `attempt-1 context packet lacks the ${STANDALONE_FROZEN_SOURCE_SECTION} section` };
    }
    const authoritySection = encodeByteSection("standalone-review-authority", JSON.stringify({
      runId: handle.runId,
      scope: authority.scope,
      role: retryAuthority.role,
      attempt: 2,
    }));
    if (!authoritySection.ok) return { ok: false, message: authoritySection.error.message };
    if (attemptOne.value.schemaVersion !== authority.schemaVersion) {
      return { ok: false, message: "retry predecessor protocol differs from frozen registration" };
    }
    const packetInput = { requestId: retryAuthority.requestId, role: retryAuthority.role,
      requiredSkill: attemptOne.value.requiredSkill,
      fixedContext: Object.freeze([authoritySection.value, frozenSource]), variableContext: Object.freeze([]) };
    const rebuilt = authority.schemaVersion === 2 ? buildReviewerContextPacket(packetInput, standaloneRequestProtocol(authority.reviewerProtocol))
      : buildContextPacket({ ...packetInput, outputContract: attemptOne.value.outputContract });
    if (!rebuilt.ok) return { ok: false, message: rebuilt.error.message };
    if (rebuilt.value.digest !== retryAuthority.contextDigest) {
      return {
        ok: false,
        message: `rebuilt attempt-2 context digest ${rebuilt.value.digest} differs from the frozen roster digest ${retryAuthority.contextDigest}`,
      };
    }
    const published = await handle.publishContext(rebuilt.value);
    if (!published.ok) return { ok: false, message: published.error.message };
    packet = rebuilt;
  }
  const effectId = standaloneRetryEffectId(slot.slotId, retryAuthority.requestId);
  if (!effectId.ok) return { ok: false, message: effectId.message };
  const publication = durablePublicationDigest(handle, effectId.value);
  if (publication.kind === "corrupt") return { ok: false, message: publication.message };
  if (publication.kind === "found") {
    const parsed = parseIssuedSpawnRequest(resolver, {
      ...input,
      issuance: {
        schemaVersion: 1,
        kind: "issued-spawn-request-proof",
        runId: handle.runId,
        effectId: effectId.value,
        publicationDigest: publication.digest,
        batchIndex: 0,
      },
    });
    if (!parsed.ok) return { ok: false, message: `durable standalone retry request is invalid: ${parsed.error.message}` };
    return { ok: true, request: parsed.value };
  }
  const publishedBatch = await publishReviewInitialBatch(handle, [input], [packet.value], retryLabel, emissionAuthority);
  return publishedBatch.ok
    ? { ok: true, request: publishedBatch.requests[0]! }
    : { ok: false, message: publishedBatch.message };
}
