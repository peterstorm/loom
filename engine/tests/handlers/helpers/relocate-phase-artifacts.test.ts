/**
 * The `helper orchestration relocate-phase-artifacts` shell (ADR-0107) on the
 * skeleton fixture repository, end to end: the real case of a run handed to
 * another machine whose TaskGraph names its plan by the old machine's
 * absolute path. The brief refuses and names the relocation; the operator
 * relocates; the graph reloads through the State File parser with the audit,
 * the brief renders again, and a replay changes nothing. The decision itself
 * is pinned in tests/core/phase-artifact-relocation.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createRelocatePhaseArtifactsOperation } from "../../../src/handlers/helpers/relocate-phase-artifacts";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import type { SubagentActivity } from "../../../src/handlers/helpers/subagent-quiescence";
import { renderTaskImplementationBrief } from "../../../src/orchestration/implementation-brief";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";
import {
  briefOf,
  cleanupSkeletonRepos,
  graphOf,
  skeletonRepo,
  statusDocument,
  type RawStateFile,
  type SkeletonRepo,
} from "../../fixtures/skeleton-repo";
import { LOOM_PACKAGE_ROOT } from "../../../src/utils/loom-package-root";

afterEach(cleanupSkeletonRepos);

const FORMER = "/Users/someone/dev/java/alert-bridge";
const RELOCATE = ["--from", FORMER, "--reason", "run handed to another machine"] as const;
const relocate = (args: readonly string[] = RELOCATE, active: SubagentActivity = quiescentActivity) =>
  createRelocatePhaseArtifactsOperation(active)(args);

/** The fixture run as the other machine recorded it: its plan and spec by absolute path. */
function movedRun(): Readonly<{ repo: SkeletonRepo; plan: string; spec: string }> {
  const repo = skeletonRepo();
  const { plan_file: plan, spec_file: spec } = repo.rawState();
  if (typeof plan !== "string" || typeof spec !== "string") throw new Error("fixture: plan_file and spec_file are recorded");
  repo.rewriteState((raw) => ({
    ...raw,
    plan_file: `${FORMER}/${plan}`,
    spec_file: `${FORMER}/${spec}`,
    phase_artifacts: { ...(raw.phase_artifacts as RawStateFile), architecture: `${FORMER}/${plan}` },
  }));
  return { repo, plan, spec };
}

const briefRefusal = (repo: SkeletonRepo, taskId: string): string => {
  const rendered = renderTaskImplementationBrief(repo.statePath, LOOM_PACKAGE_ROOT, { taskId, operatorNotes: [] });
  if (rendered.ok) throw new Error(`expected ${taskId}'s brief to refuse`);
  return rendered.error;
};

describe("relocate-phase-artifacts", () => {
  it("is a parent-only, flags-only operation behind the runtime handshake", () => {
    expect(ORCHESTRATION_OPERATIONS["relocate-phase-artifacts"])
      .toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
  });

  it("a moved run's brief names the relocation instead of failing on the missing plan", () => {
    const { repo } = movedRun();
    const refusal = briefRefusal(repo, "T4");
    expect(refusal).toContain(`plan_file ${FORMER}/`);
    expect(refusal).toContain(`helper orchestration relocate-phase-artifacts --from ${FORMER} --reason`);
    expect(refusal).not.toContain("ENOENT");
  });

  it("re-anchors the moved run's artifacts, audited, and the brief and status work again", async () => {
    const { repo, plan, spec } = movedRun();
    expect(await relocate()).toEqual({ kind: "allow" });

    const raw = repo.rawState();
    expect(raw.plan_file).toBe(plan);
    expect(raw.spec_file).toBe(spec);
    expect((raw.phase_artifacts as RawStateFile).architecture).toBe(plan);
    expect(raw.phase_artifact_relocations).toEqual([{
      schemaVersion: 1,
      kind: "phase-artifacts-relocated",
      from: FORMER,
      reason: "run handed to another machine",
      rewrites: [
        { field: "spec_file", before: `${FORMER}/${spec}`, after: spec },
        { field: "plan_file", before: `${FORMER}/${plan}`, after: plan },
        { field: "phase_artifacts.architecture", before: `${FORMER}/${plan}`, after: plan },
      ],
    }]);
    // The State File parser accepts the relocated graph with its audit.
    expect(graphOf(repo).phase_artifact_relocations).toHaveLength(1);
    expect(briefOf(repo, "T4")).toContain(plan);
    expect(statusDocument(repo)).toBeDefined();
  });

  it("is idempotent: a replay changes no byte of the State File", async () => {
    const { repo } = movedRun();
    expect(await relocate()).toEqual({ kind: "allow" });
    const settled = JSON.stringify(repo.rawState());
    expect(await relocate()).toEqual({ kind: "allow" });
    expect(JSON.stringify(repo.rawState())).toBe(settled);
  });

  it("refuses without changing state when a relocated file is missing here", async () => {
    const { repo, plan } = movedRun();
    repo.remove(plan);
    const before = JSON.stringify(repo.rawState());
    expect(await relocate()).toMatchObject({ kind: "error", message: expect.stringContaining(`relocates to ${plan}`) });
    expect(JSON.stringify(repo.rawState())).toBe(before);
  });

  it("refuses without changing state when --from is not the root the paths were recorded under", async () => {
    const { repo } = movedRun();
    const before = JSON.stringify(repo.rawState());
    const wrongRoot = ["--from", "/Users/someone/dev/java/other", "--reason", "wrong root"];
    expect(await relocate(wrongRoot)).toMatchObject({ kind: "error", message: expect.stringContaining("under neither --from") });
    expect(JSON.stringify(repo.rawState())).toBe(before);
  });

  it("refuses while a subagent is active, and when one appears under the lock", async () => {
    const { repo } = movedRun();
    const before = JSON.stringify(repo.rawState());
    expect(await relocate(RELOCATE, heldActivity)).toMatchObject({
      kind: "error", message: expect.stringContaining("Phase artifact relocation refused while a subagent is active"),
    });
    expect(await relocate(RELOCATE, appearsUnderTheLock().probe)).toMatchObject({
      kind: "error", message: expect.stringContaining("became active before the phase artifact relocation could commit"),
    });
    expect(JSON.stringify(repo.rawState())).toBe(before);
  });

  it("refuses malformed arguments before reading the TaskGraph", async () => {
    expect(await relocate(["--from", "relative", "--reason", "why"]))
      .toMatchObject({ kind: "error", message: expect.stringContaining("must be an absolute path") });
  });

  it("the State File refuses a malformed relocation audit at load", () => {
    const { repo } = movedRun();
    repo.rewriteState((raw) => ({
      ...raw,
      phase_artifact_relocations: [{ schemaVersion: 1, kind: "phase-artifacts-relocated", from: FORMER, reason: "x", rewrites: [] }],
    }));
    expect(() => graphOf(repo)).toThrow(/phase_artifact_relocations\[0\] rewrites must name at least one path/);
  });
});
