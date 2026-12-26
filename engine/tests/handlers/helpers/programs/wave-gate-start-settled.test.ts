/** `start wave-gate` over a contract revised after a claimant's Wave completed (ADR-0197), through the real CLI. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { StateManager } from "../../../../src/state-manager";
import type { AcceptanceContract } from "../../../../src/core/acceptance-contract";
import { contentDigest } from "../../../fixtures/acceptance-fixtures";
import { completedWaveGateFixture, satisfiedProof, taskFixture } from "../../../fixtures/task-lifecycle";
import { cliResult, disposeWaveProjects, project, X_CONTRACT, X_CONTRACT_FILES, X_SURFACE } from "../../../fixtures/wave-gate-project";

afterAll(disposeWaveProjects);

const TYPES = 'export type Outcome = Readonly<{ kind: "won" }> | Readonly<{ kind: "lost" }>;\nexport const x = 1;\n';
const ACCEPTANCE = 'import { it } from "vitest";\nit("AS-001: the Wave progresses", () => {});\n';
const EARLY = "src/early.ts";

const settledTask = (id: string, files: readonly string[], anchors: readonly string[]) => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...files], spec_anchors: [...anchors], spec_contributions: [],
  status: "completed", proof: satisfiedProof(files), review_status: "passed",
});

/** Wave 1 wrote CT-1 and settled `early` for AS-001; Wave 2 is implemented; CT-1's types file was revised since. */
async function revisedProject(early: string, seams: Pick<AcceptanceContract, "runtimeSeams"> = {}) {
  const p = project([], ["src/y.ts"]);
  writeFileSync(join(p.root, X_SURFACE.types), TYPES);
  mkdirSync(join(p.root, "tests"), { recursive: true });
  writeFileSync(join(p.root, X_SURFACE.acceptance), ACCEPTANCE);
  writeFileSync(join(p.root, EARLY), early);
  const paths = [{ path: X_SURFACE.types, sha256: contentDigest(TYPES) }, { path: X_SURFACE.acceptance, sha256: contentDigest(ACCEPTANCE) }] as const;
  const contract: AcceptanceContract = {
    ...X_CONTRACT, ...seams, contractTask: "T8", freeze: { state: "revised", paths },
    revisions: [{ revision: 1, reason: "a variant was missing", previous: [{ path: X_SURFACE.types, sha256: contentDigest("old") }, paths[1]], paths, revalidatedTaskIds: [] }],
  };
  await new StateManager(p.statePath).update((graph) => ({
    ...graph,
    current_wave: 2,
    tasks: [
      settledTask("T8", X_CONTRACT_FILES, []), settledTask("T9", [EARLY], ["AS-001"]),
      ...graph.tasks.map((task) => ({ ...task, wave: 2, files_modified: ["src/y.ts"], spec_anchors: ["FR-001"] })),
    ],
    export_bindings: [],
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    acceptance_contracts: [contract],
  }));
  return p;
}

const startWave2 = (p: Awaited<ReturnType<typeof revisedProject>>) =>
  cliResult(p, ["start", "wave-gate", "--runs-root", p.runsRoot, "--run", "run.current"], JSON.stringify({ wave: 2 }));

describe("start wave-gate after a revision of a settled contract", () => {
  it("claims no run while a settled file breaks the revised types, and names the Task that may change it", async () => {
    const p = await revisedProject('export type Outcome = Readonly<{ kind: "won" }>;\n');
    const result = await startWave2(p);
    const said = `${result.stdout}${result.stderr}`;
    expect(result.status, said).not.toBe(0);
    expect(said).toContain("wave 2 cannot start its Wave Gate: code of completed Waves breaks a contract revised since");
    expect(said).toContain(EARLY);
    expect(said).toContain("add-task --sealed-file");
    expect(existsSync(join(p.runsRoot, "run.current"))).toBe(false);
  }, 60_000);

  it("names a bypassed runtime seam before it judges what completed Waves settled", async () => {
    const p = await revisedProject('export type Outcome = Readonly<{ kind: "won" }>;\n', { runtimeSeams: [{ symbol: "serveRequest", source: "host" }] });
    const result = await startWave2(p);
    const said = `${result.stdout}${result.stderr}`;
    expect(result.status, said).not.toBe(0);
    expect(said).toContain("wave 2's Wave Gate would refuse its completion for runtime seams, so it cannot start");
    expect(said).not.toContain("code of completed Waves");
  }, 60_000);

  it("starts once the settled file conforms", async () => {
    const p = await revisedProject('export type { Outcome } from "./x";\n');
    const result = await startWave2(p);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(p.runsRoot, "run.current"))).toBe(true);
  }, 60_000);
});
