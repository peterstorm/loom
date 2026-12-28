/**
 * Test fixture: Wave 2 implemented after Wave 1 wrote CT-1 and settled
 * `src/early.ts` for AS-001, with CT-1's types file revised since (ADR-0197).
 */
import type { AcceptanceContract } from "../../src/core/acceptance-contract";
import type { TaskGraph } from "../../src/types";
import { contentDigest } from "./acceptance-fixtures";
import { completedWaveGateFixture, satisfiedProof, taskFixture } from "./task-lifecycle";
import { X_CONTRACT, X_CONTRACT_FILES, X_SURFACE } from "./wave-gate-project";

const TYPES = 'export type Outcome = Readonly<{ kind: "won" }> | Readonly<{ kind: "lost" }>;\nexport const x = 1;\n';
/** The acceptance file's text; it names no runtime seam. */
export const ACCEPTANCE ='import { it } from "vitest";\nit("AS-001: the Wave progresses", () => {});\n';

/** The file Wave 1 settled, which a revision of CT-1 may have broken. */
export const EARLY = "src/early.ts";
/** `EARLY` declaring the union of the revised types itself, as the old ones had it. */
export const BREAKING_EARLY = 'export type Outcome = Readonly<{ kind: "won" }>;\n';
export const CONFORMING_EARLY = 'export type { Outcome } from "./x";\n';

/** The files of a project under the revised contract, `EARLY` holding `early`. */
export const revisedContractFiles = (early: string): Readonly<Record<string, string>> => ({
  [X_SURFACE.types]: TYPES, [X_SURFACE.acceptance]: ACCEPTANCE, [EARLY]: early,
});

const settledTask = (id: string, files: readonly string[], anchors: readonly string[]) => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...files], spec_anchors: [...anchors], spec_contributions: [],
  status: "completed", proof: satisfiedProof(files), review_status: "passed",
});

/** `graph` with its Tasks, each over `src/y.ts`, moved to Wave 2 behind the completed Wave 1 and its revised contract. */
export function underRevisedContract(graph: TaskGraph, seams: Pick<AcceptanceContract, "runtimeSeams"> = {}): TaskGraph {
  const paths = [{ path: X_SURFACE.types, sha256: contentDigest(TYPES) }, { path: X_SURFACE.acceptance, sha256: contentDigest(ACCEPTANCE) }] as const;
  const contract: AcceptanceContract = {
    ...X_CONTRACT, ...seams, contractTask: "T8", freeze: { state: "revised", paths },
    revisions: [{ revision: 1, reason: "a variant was missing", previous: [{ path: X_SURFACE.types, sha256: contentDigest("old") }, paths[1]], paths, revalidatedTaskIds: [] }],
  };
  return {
    ...graph,
    current_wave: 2,
    tasks: [
      settledTask("T8", X_CONTRACT_FILES, []), settledTask("T9", [EARLY], ["AS-001"]),
      ...graph.tasks.map((task) => ({ ...task, wave: 2, files_modified: ["src/y.ts"], spec_anchors: ["FR-001"] })),
    ],
    export_bindings: [],
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    acceptance_contracts: [contract],
  };
}
