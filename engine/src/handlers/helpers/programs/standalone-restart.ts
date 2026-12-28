/**
 * Restart a standalone review in its own run (ADR-0204): every reviewer or
 * verifier whose two attempts were both refused gets a fresh slot, and the
 * review goes on. The rules are `core/standalone-slot-restart.ts`.
 *
 * The restart is recorded before anything of the fresh slot is issued, so a
 * crash after it is completed by the next resume.
 */
import { parseAgentRosterSlot, rosterSlotErrorMessages, type AgentRosterSlot } from '../../../core/orchestration-contract';
import { restartOfSlot } from '../../../core/standalone-slot-restart';
import type { RunDirHandle } from '../../../orchestration/run-directory-handle';
import { readSlotRestarts, recordSlotRestart } from '../../../orchestration/slot-restart-store';
import { failed, type FacadeDriveResult, type ProgramParse } from './program-result';
import type { RegisteredStandaloneProgram } from './registration';
import { reviewerProtocolResolver } from './reviewer-protocol-resolution';
import { storedRequestPacket } from './slot-restart-requests';
import { resumeStandaloneFacade } from './standalone';

/** The slot a drive stopped at because both its attempts were refused, or null. */
function exhaustedSlotOf(driven: FacadeDriveResult): string | null {
  if (!driven.ok || driven.action.kind !== "blocked") return null;
  const { diagnostic } = driven.action;
  if (diagnostic.kind === "terminal-blocked") return diagnostic.failed.slotId;
  return diagnostic.kind === "refutation-verifier-exhausted" ? diagnostic.slotId : null;
}

/** The exhausted slot as it was issued: both its attempts are among the run's reserved requests. */
function issuedSlot(handle: RunDirHandle, slotId: string): ProgramParse<AgentRosterSlot> {
  const issued = handle.readIssuedRequests();
  if (!issued.ok) return { ok: false, message: issued.error.message };
  const attempt = (wanted: 1 | 2) => issued.value.find((request) => request.slotId === slotId && request.attempt === wanted);
  const slot = parseAgentRosterSlot(attempt(1), attempt(2));
  return slot.ok ? slot : { ok: false, message: `exhausted slot ${slotId} is not on record: ${rosterSlotErrorMessages(slot.error).join("; ")}` };
}

/**
 * Why a reviewer's answers cannot be judged over the packets of `slot`, which a
 * fresh slot would be asked with again (ADR-0206), or null. A verifier's packet
 * and a successor's hold nothing that citations are checked against.
 */
function unjudgeable(handle: RunDirHandle, registration: RegisteredStandaloneProgram, { attempts }: AgentRosterSlot): string | null {
  if (registration.schemaVersion === 3 || attempts[0].program !== "standalone-review") return null;
  const protocolOf = reviewerProtocolResolver(handle, registration);
  for (const request of attempts) {
    const protocol = protocolOf(request);
    if (!protocol.ok) return protocol.error.message;
  }
  return null;
}

/** Give `slotId` a fresh slot, asked what it was asked, and record it; the problem when that cannot be done, else null. */
async function restartSlot(handle: RunDirHandle, registration: RegisteredStandaloneProgram, slotId: string): Promise<string | null> {
  const slot = issuedSlot(handle, slotId);
  if (!slot.ok) return slot.message;
  const [first, retry] = slot.value.attempts;
  const askedFirst = storedRequestPacket(handle, first, registration);
  if (!askedFirst.ok) return askedFirst.message;
  const askedRetry = storedRequestPacket(handle, retry, registration);
  if (!askedRetry.ok) return askedRetry.message;
  const recorded = readSlotRestarts(handle);
  if (!recorded.ok) return recorded.error;
  const restarted = restartOfSlot(slot.value, [askedFirst.value, askedRetry.value], recorded.value);
  if (!restarted.ok) return restarted.error;
  const problem = unjudgeable(handle, registration, slot.value);
  if (problem !== null) return problem;
  for (const packet of restarted.value.packets) {
    const published = await handle.publishContext(packet);
    if (!published.ok) return published.error.message;
  }
  return recordSlotRestart(handle, recorded.value, restarted.value.restart);
}

/**
 * Give every exhausted slot of the review a fresh one and drive it on. The
 * review is resumed first, because only that judges the last answers. One with
 * no exhausted slot is refused, so a second call right after a restart gives
 * nothing more away. A failure after the first slot was restarted says which
 * were, because their restarts stand.
 */
export async function restartStandaloneFacade(handle: RunDirHandle, registration: RegisteredStandaloneProgram): Promise<FacadeDriveResult> {
  let driven = await resumeStandaloneFacade(handle, registration);
  let exhausted = exhaustedSlotOf(driven);
  if (driven.ok && exhausted === null) {
    return failed(`run ${handle.runId} has no reviewer or verifier whose both attempts were refused, so there is nothing to restart; resume it`);
  }
  const restarted: string[] = [];
  while (exhausted !== null) {
    const problem = await restartSlot(handle, registration, exhausted);
    if (problem !== null) return failedAfter(restarted, `slot ${exhausted} was not restarted: ${problem}`);
    restarted.push(exhausted);
    driven = await resumeStandaloneFacade(handle, registration);
    exhausted = exhaustedSlotOf(driven);
  }
  return driven.ok ? driven : failedAfter(restarted, driven.message);
}

/** A failure that also says which slots this call had `restarted` before it. */
const failedAfter = (restarted: readonly string[], message: string): FacadeDriveResult =>
  failed(restarted.length === 0 ? message : `${message} (restarted before that, and still so: ${restarted.join(", ")})`);
