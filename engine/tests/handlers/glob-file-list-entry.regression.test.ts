/**
 * ADR-0142 regression: a TaskGraph populated before file-list entries were
 * parsed may hold a glob-shaped entry (a plan's File Structure line naming
 * files to delete, `src/core/{garmin-*,…}.ts`). Its engine-added Distill Task
 * inherited the entry, and `helper orchestration status` and `brief` then
 * lstat'ed it and refused the dispatch:
 *
 *   Task T9: cannot observe its skeleton paths: src/core/{…}.ts: cannot observe it (ENAMETOOLONG: …)
 *
 * The State File still loads. Status and the brief report the entry as not a
 * repository path, not observed, and neither refuses; registration and
 * settlement of the Distill Task proceed over its real paths.
 */
import { afterEach, describe, expect, it } from "vitest";
import { DISTILL_AGENT } from "../../src/core/model-profiles";
import { evaluateProofObligations } from "../../src/core/proof-obligations";
import { skeletonStatusReport } from "../../src/core/skeleton/status";
import { observeSkeletons } from "../../src/orchestration/skeleton-observation";
import type { Task } from "../../src/types";
import {
  authorityOf,
  briefOf,
  cleanupSkeletonRepos,
  graphOf,
  orchestrationStatus,
  PATHS,
  registered,
  settleAttempt,
  skeletonRepo,
  someLine,
  statusDocument,
  statusOutcomes,
  storedTask,
  type SkeletonRepo,
} from "../fixtures/skeleton-repo";
import { taskFixture, trustedPassEvidence } from "../fixtures/task-lifecycle";

afterEach(cleanupSkeletonRepos);

/** A brace glob whose one segment is longer than any file name may be, as the live run's was. */
const LONG_GLOB = `src/core/{${Array.from({ length: 40 }, (_, index) => `garmin-module-${index}-*`).join(",")}}.ts`;
const STAR_GLOB = "scripts/*";

function implemented(task: Task): Task {
  if (task.proof === undefined) throw new Error(`fixture: ${task.id} has no Proof`);
  const proof = evaluateProofObligations(task.proof.obligations, trustedPassEvidence(task.file_list ?? []));
  if (proof.state !== "satisfied") throw new Error(`fixture: ${task.id} is not satisfiable by a trusted pass`);
  return taskFixture({ ...task, status: "implemented", proof });
}

/** Wave 2 implemented, with a Distill Task `T9` whose scope inherited two glob entries. */
function wedgedDistillWave(): SkeletonRepo {
  const repo = skeletonRepo();
  // The globs' directories exist, as in the live run, so an lstat reaches the over-long segment.
  repo.write("src/core/kept.ts", "export const kept = 1;\n");
  repo.write("scripts/kept.ts", "export const kept = 1;\n");
  repo.commit("directories the globs name");
  const graph = graphOf(repo);
  const distill = taskFixture({
    id: "T9", description: "Distill pass for Wave 2", agent: DISTILL_AGENT, wave: 2, depends_on: [],
    file_list: [PATHS.tsPricing, LONG_GLOB, STAR_GLOB], spec_anchors: [], spec_contributions: [],
  });
  const tasks = [...graph.tasks.map((task) => (task.wave === 2 ? implemented(task) : task)), distill];
  repo.rewriteState((raw) => ({ ...raw, tasks: JSON.parse(JSON.stringify(tasks)) }));
  return repo;
}

describe("a glob-shaped file_list entry in an already-populated TaskGraph (ADR-0142)", () => {
  it("still loads: old State Files keep their entries", () => {
    const repo = wedgedDistillWave();

    expect(graphOf(repo).tasks.find(({ id }) => id === "T9")?.file_list).toEqual([PATHS.tsPricing, LONG_GLOB, STAR_GLOB]);
  });

  it("is never lstat'ed: the skeleton observation succeeds without it, and status's report names it not observed", () => {
    const repo = wedgedDistillWave();
    const graph = graphOf(repo);
    const pass = graph.tasks.find(({ id }) => id === "T9");
    if (pass === undefined) throw new Error("fixture task");

    const observed = observeSkeletons(repo.root, graph, [pass], [pass]);

    expect(observed).toMatchObject({ ok: true });
    if (!observed.ok) return;
    expect([...observed.value.observations.keys()]).toEqual([PATHS.tsPricing]);
    const report = skeletonStatusReport(graph, observed.value.observations, observed.value.unresolved);
    expect(report.kind === "reported" ? report.notPaths : report).toEqual([
      { taskId: "T9", entry: LONG_GLOB, reason: { kind: "glob", shapes: ["brace", "star"] } },
      { taskId: "T9", entry: STAR_GLOB, reason: { kind: "glob", shapes: ["star"] } },
    ]);
  });

  it("does not wedge status: the skeleton report is reported, with the entry not observed", () => {
    const repo = wedgedDistillWave();

    const human = orchestrationStatus(repo, false);

    expect(human.stdout).not.toContain("ENAMETOOLONG");
    expect(human.stdout).not.toContain("skeletons: unobserved");
    expect(someLine(human.stdout, "T9", LONG_GLOB, "not a repository path (a glob: brace, star), not observed")).toBe(true);
    expect(someLine(human.stdout, "T9", STAR_GLOB, "not a repository path (a glob: star), not observed")).toBe(true);
    expect(statusOutcomes(statusDocument(repo)).map(({ path }) => path)).not.toContain(LONG_GLOB);
  });

  it("does not wedge the brief: it renders and names the entry not observed", () => {
    const repo = wedgedDistillWave();

    const brief = briefOf(repo, "T9");

    expect(brief).not.toContain("ENAMETOOLONG");
    expect(someLine(brief, LONG_GLOB, "not a repository path (a glob: brace, star), not observed")).toBe(true);
  });

  it("does not wedge registration or settlement of the Distill Task", async () => {
    const repo = wedgedDistillWave();

    const authority = authorityOf(await registered(repo, "T9"), "T9");
    expect(storedTask(repo.rawState(), "T9").active_implementation_attempt).toBeDefined();
    const pricing = repo.read(PATHS.tsPricing) ?? "";
    repo.write(PATHS.tsPricing, `${pricing}\n`);
    const settled = await settleAttempt(repo, authority, [PATHS.tsPricing]);

    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "implemented" } });
  });
});
