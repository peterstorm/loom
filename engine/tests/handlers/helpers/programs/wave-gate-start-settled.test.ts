/** `start wave-gate` over a contract revised after a claimant's Wave completed (ADR-0197), through the real CLI. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { StateManager } from "../../../../src/state-manager";
import type { AcceptanceContract } from "../../../../src/core/acceptance-contract";
import { write } from "../../../fixtures/git-repository";
import { BREAKING_EARLY, CONFORMING_EARLY, EARLY, revisedContractFiles, underRevisedContract } from "../../../fixtures/revised-contract-wave";
import { cliResult, disposeWaveProjects, project } from "../../../fixtures/wave-gate-project";

afterAll(disposeWaveProjects);

/** Wave 1 wrote CT-1 and settled `early` for AS-001; Wave 2 is implemented; CT-1's types file was revised since. */
async function revisedProject(early: string, seams: Pick<AcceptanceContract, "runtimeSeams"> = {}) {
  const p = project([], ["src/y.ts"]);
  for (const [path, contents] of Object.entries(revisedContractFiles(early))) write(p.root, path, contents);
  await new StateManager(p.statePath).update((graph) => underRevisedContract(graph, seams));
  return p;
}

const startWave2 = (p: Awaited<ReturnType<typeof revisedProject>>) =>
  cliResult(p, ["start", "wave-gate", "--runs-root", p.runsRoot, "--run", "run.current"], JSON.stringify({ wave: 2 }));

describe("start wave-gate after a revision of a settled contract", () => {
  it("claims no run while a settled file breaks the revised types, and names the Task that may change it", async () => {
    const p = await revisedProject(BREAKING_EARLY);
    const result = await startWave2(p);
    const said = `${result.stdout}${result.stderr}`;
    expect(result.status, said).not.toBe(0);
    expect(said).toContain("wave 2 cannot start its Wave Gate: code of completed Waves breaks a contract revised since");
    expect(said).toContain(EARLY);
    expect(said).toContain("add-task --sealed-file");
    expect(existsSync(join(p.runsRoot, "run.current"))).toBe(false);
  }, 60_000);

  it("names a bypassed runtime seam before it judges what completed Waves settled", async () => {
    const p = await revisedProject(BREAKING_EARLY, { runtimeSeams: [{ symbol: "serveRequest", source: "host" }] });
    const result = await startWave2(p);
    const said = `${result.stdout}${result.stderr}`;
    expect(result.status, said).not.toBe(0);
    expect(said).toContain("wave 2's Wave Gate would refuse its completion for runtime seams, so it cannot start");
    expect(said).not.toContain("code of completed Waves");
  }, 60_000);

  it("starts once the settled file conforms", async () => {
    const p = await revisedProject(CONFORMING_EARLY);
    const result = await startWave2(p);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(p.runsRoot, "run.current"))).toBe(true);
  }, 60_000);
});
