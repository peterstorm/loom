/** Per-program no-agent advisory publisher.
 * Registration → registered checkpoint → artifact → artifact checkpoint → receipt → done checkpoint.
 * Every resume reauthenticates source and exact selected revisions; no latest inference or historical fallback.
 */
import { dirname } from "node:path";
import { canonicalStructuralEquals, concatNonEmpty, nonEmptyOf } from "../../../core/orchestration-contract";
import type { FixRoundConvergenceRecord, StandalonePublicationReference } from "../../../core/standalone-lineage-contract";
import type { StandaloneLineageSource } from "../../../core/standalone-review";
import type { PublishedStandaloneDisposition, StandaloneDispositionPublicationReference } from "../../../core/standalone-review-model";
import { registerStandaloneDisposition, standaloneDispositionReceipt, withFixRoundConvergence,
  type DeclaredStandaloneDispositionStart, type RegisteredStandaloneDispositionProgram, type StandaloneDispositionState } from "../../../core/standalone-disposition-machine";
import { parseRunDirectoryReference, parseRunEventResourcePolicy, type RunDirHandle } from "../../../orchestration/run-directory-handle";
import { readRecordedFixRoundConvergence, type RoundGit } from "./fix-round-evidence";
import { readAuthenticatedStandaloneLineageSource } from "./standalone-source";
import { openStandalonePublicationRun, prepareStandaloneDispositionRecord, readRegisteredDispositionSource, readSelectedStandaloneDisposition,
  readStandaloneDispositionPublication } from "./standalone-disposition-source";
import type { FacadeDriveResult, ProgramParse } from "./program-result";
export { readSelectedStandaloneDisposition } from "./standalone-disposition-source";

const eventPolicy = parseRunEventResourcePolicy({ maxEventBytes: 1024, maxJournalBytes: 1024, maxRecords: 1 });
if (!eventPolicy.ok) throw new Error(eventPolicy.error.message);
export const STANDALONE_DISPOSITION_EVENT_RESOURCE_POLICY = eventPolicy.value;
const encoded = (raw: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(raw));
const problem = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

export async function readStandaloneDispositionSource(reference: StandalonePublicationReference): Promise<ProgramParse<StandaloneLineageSource>> {
  try {
    openStandalonePublicationRun(reference.locator, reference.runId);
    const lineage = await readAuthenticatedStandaloneLineageSource(dirname(reference.locator), reference.locator);
    if (!lineage.ok) return lineage;
    return canonicalStructuralEquals(lineage.value.publication, reference)
      ? { ok: true, value: lineage.value } : { ok: false, message: "source publication differs from explicit Run/result identity" };
  } catch (cause) { return { ok: false, message: problem(cause) }; }
}

/** The previous Fix Round's published disposition, read against the source its registration names. */
async function readPreviousFixRound(reference: StandaloneDispositionPublicationReference): Promise<ProgramParse<PublishedStandaloneDisposition>> {
  const sourceReference = readRegisteredDispositionSource(reference);
  if (!sourceReference.ok) return sourceReference;
  const source = await readStandaloneDispositionSource(sourceReference.value);
  return source.ok ? readSelectedStandaloneDisposition(source.value, reference) : source;
}

/**
 * The convergence a declaration publishes with (loom#412). A correction keeps
 * the convergence of the v2 revision it corrects. Otherwise the rounds are the
 * previous round's recorded ones (a v1 disposition recorded none, so only its
 * own source), then this source, and Git attributes the report.
 */
async function fixRoundConvergence(declared: DeclaredStandaloneDispositionStart, source: StandaloneLineageSource, port: RoundGit,
): Promise<ProgramParse<FixRoundConvergenceRecord>> {
  if (declared.previous !== null) {
    const corrected = readSelectedStandaloneDisposition(source, declared.previous);
    if (!corrected.ok) return corrected;
    if (corrected.value.record.schemaVersion === 2) return { ok: true, value: corrected.value.record.convergence };
  }
  let earlier: readonly StandalonePublicationReference[] = [];
  if (declared.record.round.kind === "later") {
    const previous = await readPreviousFixRound(declared.record.round.previous);
    if (!previous.ok) return { ok: false, message: `the previous Fix Round's disposition cannot be read: ${previous.message}` };
    const { record } = previous.value;
    earlier = record.schemaVersion === 2 ? record.convergence.rounds : [record.source];
  }
  const rounds = concatNonEmpty(earlier, nonEmptyOf(declared.source));
  const report = await readRecordedFixRoundConvergence(rounds, port);
  return report.ok ? { ok: true, value: Object.freeze({ rounds, report: report.value }) } : report;
}

export async function prepareStandaloneDispositionFacadeStart(declared: DeclaredStandaloneDispositionStart,
  runsRoot: string, run: string, port: RoundGit): Promise<ProgramParse<RegisteredStandaloneDispositionProgram>> {
  try {
    const destination = parseRunDirectoryReference(runsRoot, run);
    if (!destination.ok) return { ok: false, message: destination.error.message };
    const source = await readStandaloneDispositionSource(declared.source);
    if (!source.ok) return source;
    const convergence = await fixRoundConvergence(declared, source.value, port);
    if (!convergence.ok) return convergence;
    const input = withFixRoundConvergence(declared, convergence.value);
    if (!input.ok) return { ok: false, message: input.error.message };
    prepareStandaloneDispositionRecord(source.value, input.value, destination.value.runDirectory);
    const registration = registerStandaloneDisposition(destination.value.runId, input.value);
    return registration.ok ? registration : { ok: false, message: registration.error.message };
  } catch (cause) { return { ok: false, message: problem(cause) }; }
}

async function rehydrate(handle: RunDirHandle, expected: RegisteredStandaloneDispositionProgram) {
  openStandalonePublicationRun(handle.runDirectory, handle.runId);
  const events = await handle.readEvents(STANDALONE_DISPOSITION_EVENT_RESOURCE_POLICY);
  if (events.length !== 0) throw new Error("no-agent disposition publication cannot import events");
  const publication = readStandaloneDispositionPublication(handle, expected);
  const source = await readStandaloneDispositionSource(publication.registration.input.source);
  if (!source.ok) throw new Error(source.message);
  return publication.reconcile(source.value);
}

export async function inspectStandaloneDispositionFacade(handle: RunDirHandle,
  registration: RegisteredStandaloneDispositionProgram): Promise<ProgramParse<StandaloneDispositionState>> {
  try { return { ok: true, value: (await rehydrate(handle, registration)).state }; }
  catch (cause) { return { ok: false, message: problem(cause) }; }
}

export async function resumeStandaloneDispositionFacade(handle: RunDirHandle,
  registration: RegisteredStandaloneDispositionProgram): Promise<FacadeDriveResult> {
  try {
    let current = await rehydrate(handle, registration);
    if (current.state.kind === "registered") {
      await handle.writeCheckpoint(JSON.stringify(current.state));
      const artifact = await handle.publishArtifactSet([{ relativePath: "disposition.json", bytes: [...encoded(current.prepared.record)] }]);
      if (!artifact.ok) return { ok: false, message: artifact.error.message };
      current = await rehydrate(handle, registration);
    }
    if (current.state.kind === "artifact-published") {
      await handle.writeCheckpoint(JSON.stringify(current.state));
      const receipt = await handle.recordReceipt(standaloneDispositionReceipt(registration));
      if (!receipt.ok) return { ok: false, message: receipt.error.message };
      current = await rehydrate(handle, registration);
    }
    if (current.published === null || current.state.kind !== "done") return { ok: false, message: "disposition publication did not complete" };
    await handle.writeCheckpoint(JSON.stringify(current.state));
    return { ok: true, action: { kind: "done", runId: handle.runId, outcome: { kind: "standalone-disposition-published",
      provenance: "DECLARED", publication: current.published.publication, receipt: current.state.receipt, record: current.published.record } } };
  } catch (cause) { return { ok: false, message: problem(cause) }; }
}

export async function startStandaloneDispositionFacade(handle: RunDirHandle,
  registration: RegisteredStandaloneDispositionProgram): Promise<FacadeDriveResult> {
  const stored = await handle.registerProgram(registration);
  return stored.ok ? resumeStandaloneDispositionFacade(handle, registration) : { ok: false, message: stored.error.message };
}
