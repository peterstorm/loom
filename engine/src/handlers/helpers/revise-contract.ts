/**
 * Record an operator Contract Revision: observe the edited frozen bytes of one
 * Acceptance Contract, then re-stamp them and return the current Wave's
 * implemented claimants to revalidation, atomically through StateManager.
 *
 * A revision also settles the contract's engine-written skeletons (AD-10,
 * FR-033): once the revision is known to be admissible, the skeleton refresh
 * (`refreshRevisedSkeletons`, `orchestration/skeleton-revision.ts`) rewrites
 * every untouched skeleton from the revised types and settles every modified
 * one stale, and the locked update commits those settlements with the
 * revision (`reviseAcceptanceContract`). Status shows a stale one as
 * `stale against revised contract`. Every binding problem the revised types
 * raise (a vanished or retyped alias) is named in the outcome; the next
 * spawn's stage two re-resolves the stamped types and blocks on it (AS-051).
 * Writes precede the locked update: a refused update leaves refreshed bytes
 * that content-addressed recognition adopts.
 *
 * Before any write the acceptance runner is asked whether the revised tests
 * load (`probeRevision`, ADR-0185). Tests that cannot load over their own
 * contract's stubs refuse the revision; an answer Loom cannot read is a notice.
 * That may take minutes, so the revision is admitted again afterwards.
 *
 * Once recorded, the files completed Waves settled are judged against the new
 * types (ADR-0196). One that no longer conforms is named with its repair; it
 * does not undo the revision, and the Wave Gate holds until it is repaired.
 */

import { dirname, resolve } from "node:path";
import type { HookHandler, TaskGraph } from "../../types";
import { taskGraphPath } from "../../config";
import { StateManager } from "../../state-manager";
import { attestationExitNote } from "../../core/attestation-mode";
import { parseContractRevisionArgs, reviseAcceptanceContract, revisionOutcomeMessage, type ContractRevisionRequest } from "../../core/contract-revision";
import type { FrozenPathObservations } from "../../core/acceptance-contract";
import { settledConformanceProblem } from "../../core/settled-claimants";
import { canonicalStructuralEquals, type DomainResult } from "../../core/orchestration-contract";
import { observeAcceptanceContracts } from "../../orchestration/frozen-path-observation";
import { probeRevision, type ProbeRevision, type RevisionProbe } from "../../orchestration/revision-collection-probe";
import { refreshRevisedSkeletons } from "../../orchestration/skeleton-revision";
import { observeSettledConformance } from "../../orchestration/settled-conformance-observation";
import { assertQuiescentUnderLock, subagentActiveRefusal, graphSubagentActivity, type SubagentActivity } from "./subagent-quiescence";
import { describeCause } from "../../utils/describe-cause";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../utils/workspace-digest";

const OPERATION = "Contract Revision";

/** The digests a revision would stamp, compared around the run that tried those bytes. */
const digestsOf = (observations: FrozenPathObservations): readonly string[] =>
  [...observations].map(([path, seen]) => `${path}\0${seen.kind === "digest" ? seen.sha256 : seen.kind}`);

/** A revision that may be recorded: the graph it was judged against and the bytes it would stamp. */
type AdmittedRevision = Readonly<{ graph: TaskGraph; observations: FrozenPathObservations }>;

/**
 * Whether the revision may be recorded now. Observed before the lock, like the
 * Wave Gate's stamp: the locked transform reads no mutable bytes, and refuses as
 * stale if the contracts under the lock name a path this observation never read.
 * The support modules beside the frozen paths answer the runtime-seam check (ADR-0109).
 */
function admitRevision(
  manager: StateManager,
  statePath: string,
  root: CanonicalRepositoryRoot,
  request: ContractRevisionRequest,
  subagentActive: SubagentActivity,
): DomainResult<AdmittedRevision, string> {
  const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
  if (refusal !== null) return { ok: false, error: refusal };
  const graph = manager.load();
  const observations = observeAcceptanceContracts(root, graph.acceptance_contracts ?? []);
  const admissible = reviseAcceptanceContract(graph, request, observations);
  return admissible.ok ? { ok: true, value: { graph, observations } } : { ok: false, error: admissible.error.message };
}

/** Why the tried bytes may not be recorded: their tests cannot load, or they are no longer the bytes that were tried. */
function triedRefusal(contract: string, { collection }: RevisionProbe, before: FrozenPathObservations, after: FrozenPathObservations): string | null {
  if (collection.kind === "broken") {
    return `Contract Revision refused, nothing is recorded: ${contract}'s revised acceptance tests cannot be run, ` +
      `even over the stubs its types describe: ${collection.faults.join("; ")}`;
  }
  return canonicalStructuralEquals(digestsOf(before), digestsOf(after))
    ? null
    : `Contract Revision refused: ${contract}'s files changed while its tests were tried; run it again`;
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

export function createReviseContractHandler(
  subagentActive: SubagentActivity = graphSubagentActivity,
  probe: ProbeRevision = probeRevision,
): HookHandler {
  return async (_stdin, args) => {
    const request = parseContractRevisionArgs(args);
    if (!request.ok) return { kind: "error", message: request.error };

    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `No task graph at ${statePath}` };
    const repository = resolveCanonicalGitRepositoryRoot(dirname(resolve(manager.getPath())));
    if (!repository.ok) {
      const reason = "message" in repository.error ? repository.error.message : repository.error.kind;
      return { kind: "error", message: `Contract Revision needs the TaskGraph's Git repository: ${reason}` };
    }

    try {
      // A refused revision must not touch a skeleton: admit it, try its tests,
      // admit it again, then write, then commit under the lock (which decides again).
      const admit = () => admitRevision(manager, statePath, repository.value, request.value, subagentActive);
      const tried = admit();
      if (!tried.ok) return { kind: "error", message: tried.error };
      const seen = await probe(repository.value, tried.value.graph, request.value.contract);
      if (seen.leftover !== null) process.stderr.write(`${seen.leftover}. Remove it yourself.\n`);
      const admitted = admit();
      if (!admitted.ok) return { kind: "error", message: admitted.error };
      const { graph, observations } = admitted.value;
      const unfit = triedRefusal(request.value.contract, seen, tried.value.observations, observations);
      if (unfit !== null) return { kind: "error", message: unfit };
      const skeletons = refreshRevisedSkeletons(repository.value, graph, request.value.contract);
      if (!skeletons.ok) {
        return { kind: "error", message: `Contract Revision cannot refresh ${request.value.contract}'s skeletons: ${skeletons.error}` };
      }
      const { outcome, exits } = await manager.updateAndReturn((locked) => {
        assertQuiescentUnderLock(subagentActive, statePath, OPERATION);
        const revised = reviseAcceptanceContract(locked, request.value, observations, skeletons.value);
        if (!revised.ok) throw new Error(revised.error.message);
        const state = revised.value.graph;
        return { state, value: { outcome: revised.value, exits: attestationExitNote(locked.tasks, state.tasks) } };
      });
      process.stderr.write(revisionOutcomeMessage(outcome) + exits + collectionNotice(outcome.contract, seen) + settledNotice(repository.value, outcome.graph));
      return { kind: "passthrough" };
    } catch (error) {
      return { kind: "error", message: describeCause(error) };
    }
  };
}

export default createReviseContractHandler();
