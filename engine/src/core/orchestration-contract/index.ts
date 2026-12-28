/**
 * Orchestration shared kernel — facade, and the kernel's PUBLIC SURFACE.
 *
 * The kernel is split into pure sub-domain volumes (identity, slot-identity,
 * bytes, errors, artifacts, roster, publication, completion, diagnostics, actions, effects),
 * which form an acyclic layering — see
 * `tests/core/orchestration-contract-acyclic.test.ts`, which fails if a volume
 * ever imports one above it.
 *
 * This list is CURATED, not the union of what the volumes export. A volume
 * exports a symbol so that volumes above it can use it; that is an internal
 * relationship and says nothing about whether callers outside the kernel need
 * it. This module used to re-export the union — 142 symbols, of which 52 were
 * imported by nothing outside the kernel — and the blanket re-export is what
 * made an unused export indistinguishable from a public one.
 *
 * Adding a symbol here means committing to it as kernel API. If a caller needs
 * something not listed, add it deliberately rather than widening the surface
 * by reflex.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

// IMMUTABLE_BYTE_SEQUENCE_TAG: the well-known recognition tag the Context
// Packet's ImmutableByteSequence prototype carries (context-packets.ts). The
// equality kernel must recognize sequences without importing the packet module
// — the dependency runs the other way — so the tag travels through the global
// symbol registry and this facade is its single naming authority.
// boundedThrownCause: the ONE bounded thrown-cause capture shared by the
// packet parsers, the packet projection read-model, and the successor
// registration/capture-witness adapters. Committed as kernel API because every
// layer imports the kernel, so one owner cannot drift.
// boundDiagnosticMessage: the kernel's per-string refusal budget, committed for
// the same reason — the projection read-model bounds the parser's field-level
// diagnostic through it at the read boundary.
export { MAX_DIAGNOSTIC_MESSAGE_LENGTH, MAX_THROWN_CAUSE_TEXT_LENGTH, boundDiagnosticMessage, boundedThrownCause, allOk, canonicalRecord, canonicalStructuralEquals, concatNonEmpty, isNonEmpty, mapNonEmpty, nonEmpty, nonEmptyOf, parseArtifactByteLength, parseArtifactDigest, parseContextDigest, parseEffectId, parseOrchestrationRunId, parseRequestId, parseSlotId, IMMUTABLE_BYTE_SEQUENCE_TAG, type ArtifactByteLength, type ArtifactDigest, type ContextDigest, type DomainResult, type EffectId, type NonEmpty, type OrchestrationRunId, type RequestId, type SemanticAttempt, type SlotId } from './identity';
// The restart suffix of a slot or request id (ADR-0204). Every reader of a
// standalone run's attempts needs it, and a parser that means to accept a
// restarted slot asks for it by name.
export { baseIdentity, bySlotAttempt, isLaterAttempt, restartedIdentity, slotAttemptOrder, slotRestarts } from './slot-identity';
export { fieldFailureError } from './errors';
export { MAX_DENSE_DATA_ARRAY_LENGTH, MAX_SEMANTIC_PAYLOAD_ARRAY_LENGTH, digestRawTranscriptBytes } from './bytes';
export { AGENT_REQUIRED_SKILLS, parseFixedArtifactSlot } from './artifacts';
// canonicalExactRosterJson: the roster's own canonical JSON (its derived
// `byId` view omitted), committed so the durable panel programs compare
// recorded and replayed rosters without knowing which roster fields are derived.
export { canonicalExactRosterJson, issueExactRoster, mintAgentRequestAuthority, mintAgentRosterSlot, mintAgentRosterSlotAsOf, rosterSlotErrorMessages, sameAgentRequestAuthority, parseAgentRequestAuthority, parseStoredAgentRequestAuthority, parseStoredAgentRequestAuthorityForAttempt, parseAgentRosterSlot, parseArtifactRef, parseExactRoster, type AgentRequestAuthority, type AgentRequestIdentity, type AgentRosterSlot, type AgentRosterSlotError, type AgentRosterSlotIdentities, type ArtifactRef, type ExactRoster, type ExactRosterError, type MintedAgentRequestAuthority, type MintedAgentRosterSlot, type MintedHarnessBinding, type RosterIssuanceError } from './roster';
export { batchPublicationIdentity, createAtomicInitialPublicationClaimPort, createInitialBatchPublicationReconciler, createInitialPublicationEffectPort, createPublicationAuthorityResolver, parseBatchPublishedReceipt, parseIssuedSpawnRequest, prepareInitialBatchPublicationIntent, type AtomicInitialPublicationClaim, type BatchPublicationIdentity, type BatchPublishedReceipt, type InitialBatchPublicationIntent, type InitialPublicationEffectExecutor, type InitialPublicationEffectPort, type InitialPublicationIssuanceAuthority, type InitialSpawnRequestInput, type PublicationAuthorityResolver, type RegisteredBatchPublicationAuthority, type SpawnRequest, type TrustedPublicationRegistrationLoader } from './publication';
export { acceptedAgentResult, parseCompleteRoster, type AcceptedAgentResult, type CompleteRoster, type CompleteRosterError, type SemanticPayloadParseError } from './completion';
export { infrastructureRetryDiagnostic, semanticRetryDiagnostic, terminalBlockedDiagnostic, type BlockedDiagnostic, type InfrastructureRetryDiagnostic, type TerminalBlockedDiagnostic } from './diagnostics';
export { awaitUserAction, blockedAction, doneAction, issueInitialSpawnRequests, parseBlockedDiagnostic, rehydrateIssuedSpawnRequests, spawnBatchAction, type AwaitUserAction, type BlockedAction, type DoneAction, type ExternalAction, type SpawnBatchAction } from './actions';
export { parseEffectReceipt, parseVerifiedIndexInstalled, reconcileEffectReceipt, type ArtifactSetPublished, type CaptureRawTranscript, type CommitProtectedWaveState, type EffectIntent, type EffectReceipt, type InstallVerifiedIndex, type ProtectedWaveStateCommitted, type PublishArtifactSet, type RawTranscriptCaptured, type VerifiedIndexInstalled } from './effects';
