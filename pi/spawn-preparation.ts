/**
 * Spawn preparation: the ordered observe → expand → admit pipeline one Pi
 * spawn batch passes before any lifecycle reservation.
 *
 * The order is load-bearing, and this function is its one home:
 *
 * 1. **Observe** which task graph governs the batch. The admission's gates
 *    consume that polarity, and brief rendering reads that graph, so nothing
 *    may run before it. A refused observation (diverging authorities, a
 *    declared cwd that cannot be resolved, a repository Git cannot observe)
 *    refuses the whole batch.
 * 2. **Expand** the batch's markers in the marker-expansion stage
 *    (`expandSpawnMarkers`): review request markers first, then
 *    implementation brief markers against the observed graph (loom#258: the
 *    two triages are disjoint, so a batch may carry both), then the answer
 *    format of a role whose prompt the parent wrote (ADR-0214). The stage decides
 *    every marker before any is written, so a batch with one refused marker is
 *    refused whole with no rewrite applied; then this shell writes every
 *    rewrite into the live payload at the entry address the stage's selection
 *    minted, so every later gate (skill, phase, template, issued-request
 *    authentication, correlator and dispatch proof) judges exactly the bytes
 *    the child receives.
 * 3. **Admit** the expanded payload under the observed graph authority,
 *    telling the admission which items carry an engine-rendered brief.
 *
 * Every effect is a port, so tests drive the ordering with plain fakes. The
 * pipeline names the guard that was executing for every outcome, including a
 * crash in a port: the shell reports that guard and fails closed. A marker
 * outcome, a failed rewrite among them, is attributed to the guard of the
 * expander that owns the marker.
 */

import type { SpawnAdmission, SpawnGuardName } from "../engine/src/core/spawn-admission";
import type { ImplementationBrief, ImplementationBriefRequest } from "../engine/src/core/implementation-brief";
import type { DomainResult } from "../engine/src/core/orchestration-contract";
import type { PiSpawnEntryAddress } from "../engine/src/core/pi-spawn-input";
import { match } from "ts-pattern";
import { expandAnswerFormats } from "./answer-format-expansion";
import { expandImplementationBriefMarkers } from "./implementation-brief-expansion";
import { expandReviewRequestMarkers, type ExpandReviewRequest } from "./review-request-expansion";
import type { SpawnBatchGraphObservation } from "./spawn-graph";
import { expandSpawnMarkers, type MarkerExpander } from "./spawn-marker-expansion";

/** The task-graph authority one batch is admitted and dispatched against.
 *  `spawnGraphPath` is non-null exactly when the spawn's declared cwd, not
 *  the orchestrator runtime, supplied the graph; `active` and `path` are the
 *  resolved polarity and location every later stage consumes. */
export type SpawnBatchGraphAuthority = Readonly<{
  active: boolean;
  path: string;
  spawnGraphPath: string | null;
}>;

type MarkerGuard = "review-request-expansion" | "implementation-brief-expansion" | "answer-format";

export type SpawnPreparationGuard = SpawnGuardName | MarkerGuard;

export type SpawnPreparationPorts = Readonly<{
  /** Which graph authority the batch's declared cwds resolve to. */
  observeGraph: (input: unknown) => SpawnBatchGraphObservation;
  /** The orchestrator runtime's own graph, used when no spawn graph governs.
   *  The path is read lazily: a spawn-governed batch never resolves it. */
  runtimeGraph: Readonly<{ active: boolean; path: () => string }>;
  /** Expand one item's review request marker from the run that issued it. */
  expandReviewRequest: ExpandReviewRequest;
  /** Render the implementation brief a marker requests against the governing graph. */
  renderBrief: (graphPath: string, request: ImplementationBriefRequest) => DomainResult<ImplementationBrief, string>;
  /** Write one expanded task into the live spawn payload at the entry
   *  `address` names (`writePiSpawnTask`). */
  rewriteTask: (address: PiSpawnEntryAddress, task: string) => void;
  /** Run the Spawn Admission core over the expanded payload. Admission ports
   *  that perform I/O call `enterGuard` first, so a crash names its gate.
   *  `engineBriefs` holds the exact briefs step 2 wrote into the payload: an
   *  item whose task is one of them is engine-rendered, not parent-assembled,
   *  so the template-substitution gate does not judge it. */
  admit: (
    input: unknown,
    graph: SpawnBatchGraphAuthority,
    enterGuard: (guard: SpawnGuardName) => void,
    engineBriefs: ReadonlySet<string>,
  ) => SpawnAdmission;
}>;

export type SpawnPreparation =
  | Readonly<{ kind: "block"; guard: SpawnPreparationGuard; reason: string }>
  | Readonly<{ kind: "pass-through" }>
  | Readonly<{
      kind: "admit";
      graph: SpawnBatchGraphAuthority;
      admission: Extract<SpawnAdmission, { kind: "admit" }>;
    }>
  | Readonly<{ kind: "crashed"; guard: SpawnPreparationGuard; cause: unknown }>;

/** The batch's rewrite stages, in order: the two marker kinds, then the answer
 *  format of a role whose prompt the parent wrote. */
const markerExpanders = (
  ports: SpawnPreparationPorts,
  graph: SpawnBatchGraphAuthority,
): readonly MarkerExpander<MarkerGuard>[] => [
  { guard: "review-request-expansion", expand: (mode) => expandReviewRequestMarkers(mode, ports.expandReviewRequest) },
  {
    guard: "implementation-brief-expansion",
    expand: (mode) => expandImplementationBriefMarkers(mode, (request) => ports.renderBrief(graph.path, request)),
  },
  { guard: "answer-format", expand: expandAnswerFormats },
];

export async function prepareSpawnBatch(input: unknown, ports: SpawnPreparationPorts): Promise<SpawnPreparation> {
  let guard: SpawnPreparationGuard = "parse-pi-subagent-batch";
  try {
    const observed = ports.observeGraph(input);
    if (!observed.ok) return Object.freeze({ kind: "block", guard, reason: `BLOCKED: ${observed.error.reason}.` });
    const spawnGraphPath = match(observed.value)
      .with({ kind: "spawn" }, ({ graphPath }) => graphPath)
      .with({ kind: "runtime" }, () => null)
      .exhaustive();
    const graph: SpawnBatchGraphAuthority = Object.freeze({
      active: spawnGraphPath !== null || ports.runtimeGraph.active,
      path: spawnGraphPath ?? ports.runtimeGraph.path(),
      spawnGraphPath,
    });

    const markers = await expandSpawnMarkers(input, markerExpanders(ports, graph));
    if (!markers.ok) {
      return match(markers)
        .with({ kind: "refused" }, ({ guard: refusing, reason }): SpawnPreparation =>
          Object.freeze({ kind: "block", guard: refusing, reason }))
        .with({ kind: "crashed" }, ({ guard: crashing, cause }): SpawnPreparation =>
          Object.freeze({ kind: "crashed", guard: crashing, cause }))
        .exhaustive();
    }
    for (const rewrite of markers.rewrites) {
      guard = rewrite.guard;
      ports.rewriteTask(rewrite.address, rewrite.task);
    }
    // Admission work before its first I/O port stamps a gate (the shell's
    // routing-context read) is attributed to the brief expansion, as it was
    // before the marker kinds shared one stage.
    guard = "implementation-brief-expansion";

    const engineBriefs: ReadonlySet<string> = new Set(
      markers.rewrites.filter((rewrite) => rewrite.guard === "implementation-brief-expansion").map(({ task }) => task),
    );
    const admission = ports.admit(input, graph, (entered) => { guard = entered; }, engineBriefs);
    if (admission.kind === "block") {
      return Object.freeze({ kind: "block", guard: admission.guard, reason: admission.reason });
    }
    if (admission.kind === "pass-through") return Object.freeze({ kind: "pass-through" });
    return Object.freeze({ kind: "admit", graph, admission });
  } catch (cause) {
    return Object.freeze({ kind: "crashed", guard, cause });
  }
}
