/**
 * Record an operator Contract Revision: observe the edited frozen bytes of one
 * Acceptance Contract, then re-stamp them and return the current Wave's
 * implemented claimants to revalidation, atomically through StateManager.
 *
 * With `--apply <patch file>` (ADR-0215) the helper makes the edit itself. The
 * patch is limited to the contract's frozen paths (`core/contract-patch.ts`),
 * and every check below reads its bytes from memory, so a refused revision has
 * written nothing. The files are written under the TaskGraph lock, right
 * before the commit. When a step after that fails, what this run wrote is put
 * back under the lock, unless the revision turns out to be recorded. A process
 * that dies in between leaves patched files and no revision, which the Wave
 * Gate reports as drift; the same command recognises those files and records.
 * The same command after a recorded revision is a repeat: it writes nothing and
 * names that revision (`repeatedRevision`).
 *
 * A revision also settles the contract's engine-written skeletons (AD-10,
 * FR-033): once the revision is known to be admissible, the skeleton refresh
 * (`refreshRevisedSkeletons`, `orchestration/skeleton-revision.ts`) rewrites
 * every untouched skeleton from the revised types and settles every modified
 * one stale, and the locked update commits those settlements with the
 * revision (`withSkeletonRevision`). Status shows a stale one as
 * `stale against revised contract`. Every binding problem the revised types
 * raise (a vanished or retyped alias) is named in the outcome; the next
 * spawn's stage two re-resolves the stamped types and blocks on it (AS-051).
 * Without a patch, a commit that fails leaves refreshed bytes that
 * content-addressed recognition adopts.
 *
 * Before any write the acceptance runner is asked whether the revised tests
 * load (`probeRevision`, ADR-0185). Tests that cannot load over their own
 * contract's stubs refuse the revision; an answer Loom cannot read is a notice.
 * That may take minutes, so the revision is judged again under the lock, over
 * the bytes as they are then.
 *
 * Once recorded, the files completed Waves settled are judged against the new
 * types (ADR-0197). One that no longer conforms is named with its repair; it
 * does not undo the revision, and the Wave Gate holds until it is repaired.
 *
 * Changed types may hold a lifecycle's states. When the plan declares one and
 * no contract review compared these types with it, or Loom cannot tell, the
 * input that starts such a review is printed last (ADR-0222); it holds nothing
 * back.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { HookHandler, TaskGraph } from "../../types";
import { taskGraphPath } from "../../config";
import { StateManager } from "../../state-manager";
import { attestationExitNote } from "../../core/attestation-mode";
import { parseContractPatch, patchedTexts, planContractPatch, type PatchedFile } from "../../core/contract-patch";
import {
  holdsItsFreeze,
  parseContractRevisionArgs,
  repeatedRevision,
  reviseAcceptanceContract,
  revisableContract,
  revisionOutcomeMessage,
  withSkeletonRevision,
  type ContractRevisionCommand,
  type RevisedContract,
} from "../../core/contract-revision";
import { frozenPathsToObserve, type FrozenPathObservations } from "../../core/acceptance-contract";
import { artifactDigestOfBytes } from "../../core/digest";
import { renderOwedContractReview } from "../../core/owed-contract-review";
import { settledConformanceProblem } from "../../core/settled-claimants";
import { canonicalStructuralEquals, type ArtifactDigest, type DomainResult } from "../../core/orchestration-contract";
import { observeAcceptanceContracts, observeFrozenDigests } from "../../orchestration/frozen-path-observation";
import { probeRevision, type ProbeRevision, type RevisionProbe } from "../../orchestration/revision-collection-probe";
import { openRevisionWrites, type RevisionWrites } from "../../orchestration/revision-writes";
import { observeSettledConformance } from "../../orchestration/settled-conformance-observation";
import { observeOwedContractReviews } from "./programs";
import { assertQuiescentUnderLock, subagentActiveRefusal, graphSubagentActivity, type SubagentActivity } from "./subagent-quiescence";
import { describeCause } from "../../utils/describe-cause";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../utils/workspace-digest";

const OPERATION = "Contract Revision";

/** A patch file as it was read: its text, and the digest a revision that applies it records. */
type PatchFile = Readonly<{ text: string; sha256: ArtifactDigest }>;

/** What one call is to record, and the patch it applies, or null when the files were edited first. */
type RevisionOrder = Readonly<{ contract: string; reason: string; patch: PatchFile | null }>;

/** The order a command gives: its patch file is read once, so the digest recorded is of the text applied. */
function readOrder({ contract, reason, apply }: ContractRevisionCommand): DomainResult<RevisionOrder, string> {
  if (apply === undefined) return { ok: true, value: { contract, reason, patch: null } };
  try {
    const bytes = readFileSync(apply);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { ok: true, value: { contract, reason, patch: { text, sha256: artifactDigestOfBytes(bytes) } } };
  } catch (error) {
    return { ok: false, error: `Contract Revision cannot read the patch ${apply}: ${describeCause(error)}` };
  }
}

/** What a repeat of the contract's latest revision is told, or null when the order is a new revision. */
function repeatNotice(root: CanonicalRepositoryRoot, graph: TaskGraph, { contract, patch }: RevisionOrder): string | null {
  if (patch === null) return null;
  const frozen = frozenPathsToObserve((graph.acceptance_contracts ?? []).filter(({ id }) => id === contract));
  const repeated = repeatedRevision(graph, contract, patch.sha256, observeFrozenDigests(root, frozen));
  return repeated === null ? null : `${contract}: this patch is already recorded as revision ${repeated.revision}, and the frozen files hold it. Nothing is written.\n`;
}

/** A revision that may be recorded, the bytes it stamps, and the files a patch writes to get there. */
type JudgedRevision = Readonly<{ revised: RevisedContract; observations: FrozenPathObservations; files: readonly PatchedFile[] }>;

/** Why a revision may not be recorded, and the files of its patch when that was planned. */
type RefusedRevision = Readonly<{ message: string; files: readonly PatchedFile[] }>;

/** A note, ending in `rest`, on the files an earlier run patched and never recorded; none when there are none. */
function alreadyPatched(files: readonly PatchedFile[], rest: string): readonly string[] {
  const held = files.filter(({ holds }) => holds === "patched").map(({ path }) => path);
  return held.length === 0 ? [] : [`${held.join(", ")} already held the patched bytes${rest}`];
}

/** That note for a failure, which leaves those files as they are. */
const stillPatched = (files: readonly PatchedFile[]): readonly string[] => alreadyPatched(files, " before this run, and still does");

/** The files the patch changes in the order's contract, as they are and as they are to be. */
function plannedFiles(root: CanonicalRepositoryRoot, graph: TaskGraph, contract: string, text: string): DomainResult<readonly PatchedFile[], string> {
  const revisable = revisableContract(graph, contract);
  if (!revisable.ok) return { ok: false, error: revisable.error.message };
  const { paths } = revisable.value.contract.freeze;
  const frozen = paths.map(({ path }) => path);
  const patch = parseContractPatch(text, frozen);
  const planned = patch.ok ? planContractPatch(patch.value, paths, observeFrozenDigests(root, frozen)) : patch;
  return planned.ok ? planned : { ok: false, error: `Contract Revision refused, nothing is written: ${planned.error.message}` };
}

/**
 * Whether the revision may be recorded over the repository as it is now, a
 * patch's bytes in place of those on disk. The support modules beside the
 * frozen paths answer the runtime-seam check (ADR-0109).
 */
function judgeRevision(root: CanonicalRepositoryRoot, graph: TaskGraph, { contract, reason, patch }: RevisionOrder): DomainResult<JudgedRevision, RefusedRevision> {
  const planned = patch === null ? { ok: true as const, value: [] } : plannedFiles(root, graph, contract, patch.text);
  if (!planned.ok) return { ok: false, error: { message: planned.error, files: [] } };
  const files = planned.value;
  const observations = observeAcceptanceContracts(root, graph.acceptance_contracts ?? [], patchedTexts(files));
  const revised = reviseAcceptanceContract(graph, { contract, reason, ...(patch === null ? {} : { patchSha256: patch.sha256 }) }, observations);
  return revised.ok
    ? { ok: true, value: { revised: revised.value, observations, files } }
    : { ok: false, error: { message: revised.error.message, files } };
}

/** The digests a revision would stamp, compared around the run that tried those bytes. */
const digestsOf = (observations: FrozenPathObservations): readonly string[] =>
  [...observations].map(([path, seen]) => `${path}\0${seen.kind === "digest" ? seen.sha256 : seen.kind}`);

const brokenTests = (contract: string, faults: readonly string[]): string =>
  `Contract Revision refused, nothing is recorded: ${contract}'s revised acceptance tests cannot be run, ` +
    `even over the stubs its types describe: ${faults.join("; ")}`;

type CommitPorts = Readonly<{ manager: StateManager; root: CanonicalRepositoryRoot; subagentActive: SubagentActivity }>;
type Committed = Readonly<{ outcome: RevisedContract; notes: string }>;

/** The locked step: judge once more, write, refresh the skeletons, and answer the state to commit. */
function reviseLocked(
  locked: TaskGraph,
  order: RevisionOrder,
  tried: JudgedRevision,
  { manager, root, subagentActive }: CommitPorts,
  writes: RevisionWrites,
): Readonly<{ state: TaskGraph; value: Committed }> {
  const { contract } = order;
  assertQuiescentUnderLock(subagentActive, manager.getPath(), OPERATION);
  const judged = judgeRevision(root, locked, order);
  if (!judged.ok) throw new Error(judged.error.message);
  const { revised, observations, files } = judged.value;
  if (!canonicalStructuralEquals(digestsOf(tried.observations), digestsOf(observations))) {
    throw new Error(`Contract Revision refused: ${contract}'s files changed while its tests were tried; run it again`);
  }
  writes.patch(files);
  // The outcome names what the skeleton refresh leaves behind.
  const leftBehind = writes.leftBehind();
  const skeletons = writes.refreshSkeletons(locked, contract);
  if (!skeletons.ok) throw new Error(`Contract Revision cannot refresh ${contract}'s skeletons: ${skeletons.error}`);
  const outcome = withSkeletonRevision(revised, skeletons.value);
  const notes = [...alreadyPatched(files, ", from a run that recorded nothing"), ...leftBehind].map((note) => `${note}\n`).join("");
  return { state: outcome.graph, value: { outcome, notes: notes + attestationExitNote(locked.tasks, outcome.graph.tasks) } };
}

/** What became of the files a failed revision wrote: put back under the lock, unless the revision is recorded after all. */
async function putBackUnrecorded(manager: StateManager, contract: string, { observations }: JudgedRevision, writes: RevisionWrites): Promise<string> {
  try {
    return await manager.updateAndReturn((current) => {
      if (holdsItsFreeze(current, contract, observations)) {
        return { state: current, value: "the revision is recorded all the same, and its files stay" };
      }
      const kept = writes.putBack();
      return {
        state: current,
        value: kept.length === 0 ? "every file it had written is put back" : `not every file it had written could be put back: ${kept.join("; ")}`,
      };
    });
  } catch (error) {
    return `the files it had written could not be put back (${describeCause(error)}); run the same command again to finish the revision`;
  }
}

/**
 * Write and record the revision under one lock. When a revision with a patch
 * fails unrecorded, put back what this run wrote, as far as it can be. Without
 * a patch the refreshed skeletons stay, as do the files the operator edited.
 */
async function commitRevision(order: RevisionOrder, tried: JudgedRevision, ports: CommitPorts): Promise<Committed> {
  const writes = openRevisionWrites(ports.root);
  try {
    return await ports.manager.updateAndReturn((locked) => reviseLocked(locked, order, tried, ports, writes));
  } catch (error) {
    const undone = order.patch !== null && writes.pending()
      ? [await putBackUnrecorded(ports.manager, order.contract, tried, writes)]
      : [];
    throw new Error([describeCause(error), ...undone, ...writes.leftBehind()].join("; "), { cause: error });
  }
}

const collectionNotice = (contract: string, { collection }: RevisionProbe): string =>
  collection.kind === "untold"
    ? `Loom could not tell whether ${contract}'s revised acceptance tests load: ${collection.reason}. Run them yourself before a Task works against them.\n`
    : "";

/** What the current Wave must repair before its gate can freeze the revision, or nothing. */
function settledNotice(root: CanonicalRepositoryRoot, graph: TaskGraph): string {
  const problem = settledConformanceProblem(observeSettledConformance(root, graph));
  return problem === null ? "" : `The next Wave Gate cannot start yet: ${problem}\n`;
}

/** The review the recorded revision owes, with the input that starts it, or nothing (ADR-0222). Another contract's is left to status. */
const reviewNotice = ({ acceptance_contracts = [], ...graph }: TaskGraph, statePath: string, contract: string): string =>
  observeOwedContractReviews({ ...graph, acceptance_contracts: acceptance_contracts.filter(({ id }) => id === contract) }, statePath)
    .map((owed) => `${renderOwedContractReview(owed)}\n`).join("");

/** Try the judged revision's tests, then write and record it; what it prints, or the error that says what became of the files. */
async function tryAndRecord(graph: TaskGraph, order: RevisionOrder, tried: JudgedRevision, probe: ProbeRevision, ports: CommitPorts): Promise<string> {
  const { contract } = order;
  try {
    const seen = await probe(ports.root, graph, contract, patchedTexts(tried.files));
    if (seen.leftover !== null) process.stderr.write(`${seen.leftover}. Remove it yourself.\n`);
    if (seen.collection.kind === "broken") throw new Error(brokenTests(contract, seen.collection.faults));
    const { outcome, notes } = await commitRevision(order, tried, ports);
    return revisionOutcomeMessage(outcome) + notes + collectionNotice(contract, seen) + settledNotice(ports.root, outcome.graph) +
      reviewNotice(outcome.graph, ports.manager.getPath(), contract);
  } catch (error) {
    throw new Error([describeCause(error), ...stillPatched(tried.files)].join("; "), { cause: error });
  }
}

export function createReviseContractHandler(
  subagentActive: SubagentActivity = graphSubagentActivity,
  probe: ProbeRevision = probeRevision,
): HookHandler {
  return async (_stdin, args) => {
    const command = parseContractRevisionArgs(args);
    if (!command.ok) return { kind: "error", message: command.error };

    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `No task graph at ${statePath}` };
    const repository = resolveCanonicalGitRepositoryRoot(dirname(resolve(manager.getPath())));
    if (!repository.ok) {
      const reason = "message" in repository.error ? repository.error.message : repository.error.kind;
      return { kind: "error", message: `Contract Revision needs the TaskGraph's Git repository: ${reason}` };
    }
    const root = repository.value;

    try {
      const order = readOrder(command.value);
      if (!order.ok) return { kind: "error", message: order.error };
      const graph = manager.load();
      // A repeat writes nothing, so it is answered whatever the TaskGraph is doing now.
      const repeat = repeatNotice(root, graph, order.value);
      if (repeat !== null) {
        process.stderr.write(repeat + reviewNotice(graph, statePath, order.value.contract));
        return { kind: "passthrough" };
      }
      const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
      if (refusal !== null) return { kind: "error", message: refusal };
      const tried = judgeRevision(root, graph, order.value);
      if (!tried.ok) return { kind: "error", message: [tried.error.message, ...stillPatched(tried.error.files)].join("; ") };
      process.stderr.write(await tryAndRecord(graph, order.value, tried.value, probe, { manager, root, subagentActive }));
      return { kind: "passthrough" };
    } catch (error) {
      return { kind: "error", message: describeCause(error) };
    }
  };
}

export default createReviseContractHandler();
