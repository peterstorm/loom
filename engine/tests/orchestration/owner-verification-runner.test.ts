/**
 * The owner-verification execution shell (AD-8; FR-008, FR-015, FR-016,
 * AS-007, AS-008, AS-016, AS-017) over the CT-1 fixture repository: real Git,
 * real worktrees, and the fixture's runner stand-in launched through the
 * frozen `affectedRunner` with the matrix test as its only file.
 *
 * Every case also proves SC-004: the real workspace's bytes and its
 * Git-visible digest are identical before and after, and no worktree is left.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcceptanceContract } from "../../src/core/acceptance-contract";
import type { ArtifactDigest, DomainResult } from "../../src/core/orchestration-contract";
import { parseArtifactDigest, success } from "../../src/core/orchestration-contract/identity";
import { obligationsDigest } from "../../src/core/owner-verification/obligations";
import { ownerObservationDecision, type OwedVerification } from "../../src/core/owner-verification/owed-verification";
import type {
  InvariantVerdict,
  MatrixTestRun,
  MutationPlan,
  OwnerObligation,
  OwnerVerificationObservation,
} from "../../src/core/owner-verification/types";
import { parseReviewPath } from "../../src/core/review-packet";
import { freezeVerificationManifest } from "../../src/core/verification-manifest";
import { parseAuthorizedWaveCompletionCheck } from "../../src/core/completion-suite";
import { applyMutant, mutationPlan, MUTANT_CAP_PER_INVARIANT } from "../../src/core/owner-verification/mutation-plan";
import type { CommandExecutionResult } from "../../src/orchestration/completion-check-runner";
import type { OwnerVariant } from "../../src/orchestration/owner-mutation-workspace";
import { matrixTestRunOf } from "../../src/orchestration/mutation-run-steps";
import {
  runOwnerVerification,
  runPlan,
  verifyObligations,
  type OwnerVerificationInput,
  type RunMatrixTest,
  type RunTiming,
} from "../../src/orchestration/owner-verification-runner";
import { ownerOf } from "../../src/core/toolchains";
import { RUN_ROOT } from "../fixtures/mocha-report";
import { ownerObligation } from "../fixtures/owner-obligation";
import { present } from "../fixtures/parse-result";
import { MAVEN, mixedManifest, SCRIPTS } from "../fixtures/second-toolchain";
import {
  buildJavaOwnerVerificationRepo as buildJava,
  buildOwnerVerificationRepo as build,
  canonicalRoot,
  cleanupOwnerVerificationRepos,
  HANGING_RUNNER_TIMEOUT_MS,
  JAVA_OWNER_FIXTURE,
  OWNER_FIXTURE,
  type OwnerVerificationRepo,
  type StampedGraph,
} from "../fixtures/owner-verification-repo";

afterEach(cleanupOwnerVerificationRepos);

const TIMEOUT_MS = 60_000;

const digestOf = (raw: string): ArtifactDigest => {
  const parsed = parseArtifactDigest(raw);
  if (!parsed.ok) throw new Error(`not a digest: ${raw}`);
  return parsed.value;
};

/** The owed verification the gate hands the runner for `owed` under `stamp`, built the one way the gate builds it. */
function owedOf(stamp: readonly OwnerObligation[], owed: readonly OwnerObligation[]): OwedVerification {
  const decision = ownerObservationDecision({
    integrity: null,
    owed,
    authority: { obligationsDigest: obligationsDigest(stamp), owed: owed.map(({ invariant }) => invariant) },
  });
  if (decision.kind !== "must-run") throw new Error(`the fixture owes nothing to run: ${decision.kind}`);
  return decision.owed;
}

function inputOf(repo: OwnerVerificationRepo, overrides: Partial<OwnerVerificationInput> = {}): OwnerVerificationInput {
  const graph = repo.manager.load() as StampedGraph;
  return {
    root: canonicalRoot(repo.root),
    graph,
    wave: 1,
    owed: owedOf(graph.owner_obligations, graph.owner_obligations),
    manifest: graph.verification_manifest!,
    observeWorkspace: (): DomainResult<ArtifactDigest, string> => success(digestOf(repo.workspaceDigest())),
    ...overrides,
  };
}

/** Run owner verification and prove SC-004 around it: bytes, digest and worktrees unchanged. */
async function verify(repo: OwnerVerificationRepo, overrides: Partial<OwnerVerificationInput> = {}): Promise<OwnerVerificationObservation> {
  const bytes = repo.workspaceBytes();
  const digest = repo.workspaceDigest();
  const observation = await runOwnerVerification(inputOf(repo, overrides));
  expect(repo.workspaceBytes()).toEqual(bytes);
  expect(repo.workspaceDigest()).toBe(digest);
  expect(repo.worktrees()).toEqual([repo.root]);
  return observation;
}

function onlyVerdict(observation: OwnerVerificationObservation): InvariantVerdict {
  expect(observation.kind, JSON.stringify(observation)).toBe("verified");
  if (observation.kind !== "verified") throw new Error("unreachable");
  expect(observation.verdicts).toHaveLength(1);
  return observation.verdicts[0]!;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

describe("runOwnerVerification", () => {
  it("AS-007: FR-008: runs the unmutated matrix test first, green, then every mutant; a discriminating test kills every non-invalid mutant", async () => {
    const repo = build();
    const observation = await verify(repo);
    const verdict = onlyVerdict(observation);
    expect(verdict).toMatchObject({
      invariant: "INV-1",
      owner: OWNER_FIXTURE.owner,
      matrixTest: OWNER_FIXTURE.matrixTests.discriminating,
      coverage: { kind: "covered" },
      mutation: { kind: "verified", generated: 5, killed: 5, timedOut: 0, invalid: 0, survivors: [], unmutated: 0, ownerChangedInWave: true },
    });
    const launches = repo.runnerLaunches();
    expect(launches).toHaveLength(6);
    expect(launches[0]!.owner).toBe(repo.ownerDigest);
    for (const launch of launches) {
      expect(launch.files).toEqual([OWNER_FIXTURE.matrixTests.discriminating]);
      expect(launch.cwd.startsWith(`${repo.root}/`)).toBe(false);
      expect(launch.cwd).not.toBe(repo.root);
    }
    expect(new Set(launches.slice(1).map((launch) => launch.owner)).size).toBe(5);
    expect(launches.slice(1).every((launch) => launch.owner !== repo.ownerDigest)).toBe(true);
    // One baseline plus five mutants, each bounded by the longest one run may take.
    expect(observation).toMatchObject({ kind: "verified", boundMs: 6 * 30_000 });
  }, TIMEOUT_MS);

  it("reads a Mocha runner's absolute report files against the isolated worktree each run used: every mutant is still killed", async () => {
    const repo = build({ runner: "mocha" });
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.mutation).toMatchObject({ kind: "verified", generated: 5, killed: 5, timedOut: 0, invalid: 0, survivors: [] });
    expect(repo.runnerLaunches().every((launch) => launch.cwd !== repo.root)).toBe(true);
  }, TIMEOUT_MS);

  it("SC-002: a vacuous matrix test lets every non-invalid mutant survive", async () => {
    const repo = build({ matrixTest: "vacuous" });
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.coverage).toEqual({ kind: "covered" });
    expect(verdict.mutation).toMatchObject({ kind: "verified", generated: 5, killed: 0, invalid: 0 });
    expect(verdict.mutation.kind === "verified" ? verdict.mutation.survivors : []).toHaveLength(5);
  }, TIMEOUT_MS);

  it("AS-008: FR-008: a red baseline runs zero mutants", async () => {
    const repo = build({ runner: "red" });
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.mutation).toMatchObject({ kind: "red-baseline" });
    expect(repo.runnerLaunches()).toHaveLength(1);
  }, TIMEOUT_MS);

  it("AS-013: a mutant that hangs past the clamped time limit is killed by timeout; its process group is ended and the worktree removed", async () => {
    const repo = build({ runner: "hang-mutants" });
    const observation = await verify(repo);
    expect(onlyVerdict(observation).mutation).toMatchObject({ kind: "verified", generated: 5, killed: 0, timedOut: 5, survivors: [] });
    const launches = repo.runnerLaunches();
    expect(launches).toHaveLength(6);
    expect(launches[0]!.owner).toBe(repo.ownerDigest);
    expect(observation).toMatchObject({ kind: "verified", boundMs: 6 * HANGING_RUNNER_TIMEOUT_MS });
  }, TIMEOUT_MS);

  it("AS-013: a baseline that hangs past the time limit is the baseline-timed-out infrastructure failure, runs no mutant, and leaves no worktree", async () => {
    const repo = build({ runner: "hang" });
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.mutation).toMatchObject({ kind: "infrastructure", failure: { kind: "baseline-timed-out" } });
    expect(verdict.mutation).not.toHaveProperty("timedOut");
    expect(repo.runnerLaunches()).toHaveLength(1);
  }, TIMEOUT_MS);

  it.each([
    ["the runner cannot start", { runner: "unstartable" }, "spawn-failed", 0],
    ["the runner writes no report", { runner: "no-report" }, "report-missing", 1],
    ["the isolated copy cannot be made", { worktree: "blocked" }, "worktree-failed", 0],
  ] as const)("AS-017: FR-016: %s is a named infrastructure failure, never a kill", async (_case, options, failure, launches) => {
    const repo = build(options);
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.mutation).toMatchObject({ kind: "infrastructure", failure: { kind: failure } });
    expect(verdict.mutation).not.toHaveProperty("killed");
    expect(repo.runnerLaunches()).toHaveLength(launches);
  }, TIMEOUT_MS);

  it("FR-007: coverage resolves the tsconfig alias and the re-export barrel, and names an omitted sibling", async () => {
    const repo = build({ matrixTest: "sibling-omitting" });
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.coverage).toEqual({ kind: "missing", paths: [OWNER_FIXTURE.siblings[1]] });
  }, TIMEOUT_MS);

  it("a sibling only a later Wave lists is not yet due: the matrix test need not reach it this Wave", async () => {
    const repo = build({ matrixTest: "sibling-omitting" });
    const graph = repo.manager.load() as StampedGraph;
    const later = { ...graph.tasks[0]!, id: "T2", wave: 2, file_list: [OWNER_FIXTURE.siblings[1]] };
    const verdict = onlyVerdict(await verify(repo, { graph: { ...graph, tasks: [...graph.tasks, later] } }));
    expect(verdict.coverage).toEqual({ kind: "covered" });
  }, TIMEOUT_MS);

  it("an owner change only a contract Task made is no change the mutants cover: the baseline runs alone", async () => {
    const repo = build();
    const graph = repo.manager.load() as StampedGraph;
    const contract: AcceptanceContract = {
      schemaVersion: 1, id: "CT-1", title: "Admission surface", statement: "s", contractTask: graph.tasks[0]!.id,
      types: { kind: "file", path: "src/rules/types.ts" },
      acceptance: [{ path: "tests/admission.acceptance.test.ts", anchors: ["AS-001"] }],
      supportedDomain: null, freeze: { state: "awaiting-red" }, revisions: [],
    };
    const verdict = onlyVerdict(await verify(repo, { graph: { ...graph, acceptance_contracts: [contract] } }));
    expect(verdict.mutation).toMatchObject({ kind: "verified", generated: 0, ownerChangedInWave: false });
    expect(repo.runnerLaunches()).toHaveLength(1);
  }, TIMEOUT_MS);

  it("an exempt Invariant still runs coverage, runs no matrix test, and needs no runner", async () => {
    const repo = build({ matrixTest: "vacuous", exemption: "equivalent mutants only" });
    const noRunner = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2, kind: "loom-verification-manifest", checks: [],
    })));
    if (!noRunner.ok) throw new Error("manifest refused");
    const verdict = onlyVerdict(await verify(repo, { manifest: noRunner.value }));
    expect(verdict).toMatchObject({ coverage: { kind: "covered" }, mutation: { kind: "exempt", reason: "equivalent mutants only" } });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);

  it("AS-014: a Wave that changed only a sibling runs the baseline and generates zero mutants", async () => {
    const repo = build({ waveChanges: "sibling" });
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.mutation).toMatchObject({ kind: "verified", generated: 0, unmutated: 0, ownerChangedInWave: false });
    expect(repo.runnerLaunches()).toHaveLength(1);
  }, TIMEOUT_MS);

  it("a non-exempt owed Invariant without a frozen affectedRunner is the runner-missing infrastructure failure", async () => {
    const repo = build();
    const noRunner = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2, kind: "loom-verification-manifest", checks: [],
    })));
    if (!noRunner.ok) throw new Error("manifest refused");
    const observation = await verify(repo, { manifest: noRunner.value });
    expect(observation).toMatchObject({ kind: "unavailable", failure: { kind: "runner-missing" } });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);

  it.each([
    ["the affectedRunner", "scripts"],
    ["the runner of the toolchain `tests`", "tests"],
  ])("names %s when it cannot run the matrix test it owns (ADR-0207)", async (named, directory) => {
    const repo = build();
    const input = inputOf(repo);
    const manifest = mixedManifest({ affectedRunner: { ...MAVEN, cwd: "web" }, toolchains: [{ ...SCRIPTS, directory }] });
    const runner = present("the runner in web/", manifest.affectedRunner);
    const [obligation] = input.owed.obligations;
    // No frozen toolchain is refused its own files; the runner in web/ stands in for one that is.
    const run = { kind: "mutate" as const, obligation, owner: ownerOf(manifest, obligation.matrixTest), runner };
    const { verdicts } = await verifyObligations({
      root: input.root, graph: input.graph, wave: 1, now: () => 0, execute: async () => { throw new Error("nothing may run"); },
    }, [{ run, due: [obligation.owner] }]);
    expect(verdicts[0].mutation).toEqual({ kind: "infrastructure", failure: {
      kind: "runner-missing", detail: expect.stringContaining(`${named} cannot run ${OWNER_FIXTURE.matrixTests.discriminating}: `),
    } });
  }, TIMEOUT_MS);

  it("an owner Task without a start_sha is the missing-wave-base infrastructure failure", async () => {
    const repo = build();
    const graph = repo.manager.load() as StampedGraph;
    const unbased: StampedGraph = { ...graph, tasks: graph.tasks.map(({ start_sha: _dropped, ...task }) => task) };
    const verdict = onlyVerdict(await verify(repo, { graph: unbased }));
    expect(verdict.mutation).toMatchObject({ kind: "infrastructure", failure: { kind: "missing-wave-base" } });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);

  it("FR-016: an owner with syntax errors is the owner-unparseable infrastructure failure, and no matrix test runs", async () => {
    const repo = build();
    writeFileSync(join(repo.root, OWNER_FIXTURE.owner), "export function decide(age: number {\n  return age >= 18;\n}\n");
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.mutation).toMatchObject({
      kind: "infrastructure",
      failure: { kind: "owner-unparseable", detail: expect.stringContaining(OWNER_FIXTURE.owner) },
    });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);

  it("several owner Tasks diff the owner against their octopus merge-base", async () => {
    const repo = build();
    const graph = repo.manager.load() as StampedGraph;
    const base = graph.tasks[0]!.start_sha!;
    // A later commit that already holds the Wave's owner: alone it would leave no changed line.
    git(repo.root, "add", "--", OWNER_FIXTURE.owner);
    git(repo.root, "commit", "-qm", "second owner task");
    const later = git(repo.root, "rev-parse", "HEAD");
    const second = { ...graph.tasks[0]!, id: "T2", start_sha: later };
    const verdict = onlyVerdict(await verify(repo, { graph: { ...graph, tasks: [...graph.tasks, second] } }));
    expect(base).not.toBe(later);
    expect(verdict.mutation).toMatchObject({ kind: "verified", generated: 5, ownerChangedInWave: true });
  }, TIMEOUT_MS);

  it("SC-004: a real workspace that changed while verification ran is the real-workspace-changed failure", async () => {
    const repo = build();
    let calls = 0;
    const observeWorkspace = (): DomainResult<ArtifactDigest, string> => {
      calls += 1;
      return success(digestOf((calls === 1 ? "a" : "b").repeat(64)));
    };
    const observation = await verify(repo, { observeWorkspace });
    expect(observation).toMatchObject({ kind: "unavailable", failure: { kind: "real-workspace-changed" } });
    expect(calls).toBe(2);
  }, TIMEOUT_MS);

  it("an unobservable real workspace is never a pass", async () => {
    const repo = build();
    const observation = await verify(repo, { observeWorkspace: () => ({ ok: false, error: "git exploded" }) });
    expect(observation).toMatchObject({ kind: "unavailable", failure: { kind: "real-workspace-changed" } });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);

  it("an unreadable frontier file (ELOOP) is a coverage infrastructure failure, never a missing sibling", async () => {
    const repo = build();
    const sibling = join(repo.root, OWNER_FIXTURE.siblings[1]);
    rmSync(sibling);
    symlinkSync(sibling, sibling);
    const fixed = digestOf("d".repeat(64));
    const observation = await runOwnerVerification(inputOf(repo, { observeWorkspace: () => success(fixed) }));
    const verdict = onlyVerdict(observation);
    expect(verdict.coverage).toMatchObject({
      kind: "infrastructure",
      failure: { kind: "repository-file-unreadable", detail: expect.stringContaining(OWNER_FIXTURE.siblings[1]) },
    });
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("a tsconfig that does not parse is the alias-config-unresolvable coverage failure, never an unreadable plan", async () => {
    const repo = build();
    writeFileSync(join(repo.root, "tsconfig.json"), "{ \"compilerOptions\": { \"paths\": ");
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.coverage).toEqual({
      kind: "infrastructure",
      failure: { kind: "alias-config-unresolvable", detail: expect.stringContaining("tsconfig tsconfig.json does not parse") },
    });
  }, TIMEOUT_MS);

  it("never throws: a frontier path the filesystem refuses (ENAMETOOLONG) is a coverage infrastructure failure", async () => {
    const repo = build();
    const graph = repo.manager.load() as StampedGraph;
    const obligation: OwnerObligation = { ...graph.owner_obligations[0]!, matrixTest: `tests/${"x".repeat(300)}.matrix.test.ts` };
    const verdict = onlyVerdict(await verify(repo, { owed: owedOf(graph.owner_obligations, [obligation]) }));
    expect(verdict.coverage).toMatchObject({
      kind: "infrastructure",
      failure: { kind: "repository-file-unreadable", detail: expect.stringContaining("ENAMETOOLONG") },
    });
  }, TIMEOUT_MS);

  it("never throws: a workspace observer that throws is an unobservable workspace, never a pass", async () => {
    const repo = build();
    const observation = await verify(repo, { observeWorkspace: () => { throw new Error("EMFILE: too many open files"); } });
    expect(observation).toEqual({
      kind: "unavailable",
      failure: { kind: "real-workspace-changed", detail: expect.stringContaining("EMFILE: too many open files") },
    });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);

  it("never throws: a step that throws mid-run is the unexpected-error failure, and the after-run digest is still compared", async () => {
    const repo = build();
    const graph = repo.manager.load() as StampedGraph;
    // Only the per-obligation run reads `siblings`: the throw lands between the two digest observations.
    const exploding: readonly [OwnerObligation] = [Object.defineProperty({ ...graph.owner_obligations[0]! }, "siblings", {
      get: () => { throw new Error("EIO: i/o error, read"); },
    })];
    let calls = 0;
    const observeWorkspace = (): DomainResult<ArtifactDigest, string> => {
      calls += 1;
      return success(digestOf("e".repeat(64)));
    };
    const observation = await verify(repo, { owed: owedOf(graph.owner_obligations, exploding), observeWorkspace });
    expect(observation).toEqual({
      kind: "unavailable",
      failure: { kind: "unexpected-error", detail: expect.stringContaining("EIO: i/o error, read") },
    });
    expect(calls).toBe(2);

    let changing = 0;
    const drifting = (): DomainResult<ArtifactDigest, string> => {
      changing += 1;
      return success(digestOf((changing === 1 ? "a" : "b").repeat(64)));
    };
    const drifted = await verify(repo, { owed: owedOf(graph.owner_obligations, exploding), observeWorkspace: drifting });
    expect(drifted).toMatchObject({ kind: "unavailable", failure: { kind: "real-workspace-changed" } });
    expect(changing).toBe(2);
  }, TIMEOUT_MS);

  it("two owed obligations: verdicts follow the stamp order, and one obligation's infrastructure failure never reaches the other", async () => {
    const repo = build();
    const graph = repo.manager.load() as StampedGraph;
    const admission = graph.owner_obligations[0]!;
    // Owed first, and broken: its owner is not in the workspace, so its mutation cannot be planned.
    const absent = ownerObligation({
      invariant: "INV-2",
      title: "Absence is decided only by absent.ts",
      statement: null,
      owner: "src/absent.ts",
      siblings: [],
      matrixTest: OWNER_FIXTURE.matrixTests.vacuous,
      mutation: { kind: "verify" },
    });
    const owed = [absent, admission] as const;
    const observation = await verify(repo, { owed: owedOf([...graph.owner_obligations, absent], owed) });
    expect(observation.kind, JSON.stringify(observation)).toBe("verified");
    if (observation.kind !== "verified") return;
    expect(observation.obligationsDigest).toBe(obligationsDigest([...graph.owner_obligations, absent]));
    expect(observation.verdicts.map(({ invariant }) => invariant)).toEqual(["INV-2", "INV-1"]);
    expect(observation.verdicts[0]).toMatchObject({
      coverage: { kind: "missing", paths: ["src/absent.ts"] },
      mutation: { kind: "infrastructure", failure: { kind: "plan-drift", detail: expect.stringContaining("src/absent.ts") } },
    });
    expect(observation.verdicts[1]).toMatchObject({
      coverage: { kind: "covered" },
      mutation: { kind: "verified", generated: 5, killed: 5, survivors: [] },
    });
    // Only INV-1 ran its matrix test: the baseline and five mutants, never the vacuous test of INV-2.
    const launches = repo.runnerLaunches();
    expect(launches).toHaveLength(6);
    expect(launches.every((launch) => launch.files[0] === OWNER_FIXTURE.matrixTests.discriminating)).toBe(true);
  }, TIMEOUT_MS);

  it("never throws: a matrix test absent from the workspace reaches nothing, so every declared path is missing", async () => {
    const repo = build();
    const graph = repo.manager.load() as StampedGraph;
    const obligation: OwnerObligation = { ...graph.owner_obligations[0]!, matrixTest: "tests/absent.matrix.test.ts" };
    const verdict = onlyVerdict(await verify(repo, { owed: owedOf(graph.owner_obligations, [obligation]) }));
    expect(verdict.coverage).toEqual({ kind: "missing", paths: [OWNER_FIXTURE.owner, ...OWNER_FIXTURE.siblings] });
  }, TIMEOUT_MS);
});

describe("matrixTestRunOf", () => {
  const diagnostics = { stdoutTail: "", stderrTail: "", stdoutTruncated: false, stderrTruncated: false };
  const reportPath = (() => {
    const parsed = parseReviewPath("r.xml");
    if (!parsed.ok) throw new Error("fixture path refused");
    return parsed.value;
  })();
  const check = (() => {
    const parsed = parseAuthorizedWaveCompletionCheck({
      kind: "project-command", checkId: "project:matrix", scope: "wave", executable: "node", args: ["runner.mjs"],
      cwd: ".", timeoutMs: 1_000, reportPolicy: { kind: "required-file", path: "r.xml" },
    });
    if (!parsed.ok || parsed.value.kind !== "project-command") throw new Error("fixture check refused");
    return parsed.value;
  })();

  it("reads a timed-out execution as timed-out, whatever its report", () => {
    const execution: CommandExecutionResult = {
      ok: true,
      value: {
        check,
        execution: { kind: "observed", process: { kind: "observed", exitCode: null, timedOut: true, signal: "SIGTERM" }, report: { kind: "missing", path: reportPath }, diagnostics },
      },
    };
    expect(matrixTestRunOf(execution, 1234, RUN_ROOT)).toEqual<MatrixTestRun>({ kind: "timed-out", elapsedMs: 1234 });
  });

  it("reads a runner that could not contain its process as a run that could not start, never a report", () => {
    const execution: CommandExecutionResult = {
      ok: false,
      error: { kind: "termination-unconfirmed", message: "group survived", diagnostics },
    };
    expect(matrixTestRunOf(execution, 1, RUN_ROOT)).toEqual<MatrixTestRun>({ kind: "spawn-failed", message: "termination-unconfirmed: group survived" });
  });

  it("carries a produced report's exact bytes and the root the runner ran in", () => {
    const bytes = new TextEncoder().encode("<testsuites/>");
    const execution: CommandExecutionResult = {
      ok: true,
      value: {
        check,
        execution: {
          kind: "observed",
          process: { kind: "observed", exitCode: 0, timedOut: false, signal: null },
          report: { outcome: { kind: "produced", path: reportPath, digest: digestOf("c".repeat(64)), byteLength: bytes.byteLength }, bytes, mode: 0o644 },
          diagnostics,
        },
      },
    };
    expect(matrixTestRunOf(execution, 1, RUN_ROOT)).toEqual<MatrixTestRun>({ kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes, runRoot: RUN_ROOT } });
  });
});

/**
 * `runPlan`, the mutation sequencing policy, at its own interface: a fake
 * matrix-test port replays scripted runs and records which owner bytes each
 * run was asked for, so no worktree or process is involved.
 */
describe("runPlan", () => {
  const MATRIX = "tests/m.matrix.test.ts";
  const OWNER_TEXT = "export function decide(age: number): boolean {\n  return age >= 18;\n}\n";

  const junit = (failing: boolean): Uint8Array => new TextEncoder().encode([
    '<?xml version="1.0" encoding="UTF-8" ?>',
    `<testsuites tests="1" failures="${failing ? 1 : 0}" errors="0">`,
    `<testsuite name="${MATRIX}" tests="1" failures="${failing ? 1 : 0}" errors="0" skipped="0">`,
    `<testcase classname="${MATRIX}" name="matrix decides">${failing ? '<failure message="no">no</failure>' : ""}</testcase>`,
    "</testsuite>",
    "</testsuites>",
  ].join("\n"));
  const green: MatrixTestRun = { kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes: junit(false), runRoot: RUN_ROOT } };
  const red: MatrixTestRun = { kind: "exited", exitCode: 1, signal: null, report: { kind: "produced", bytes: junit(true), runRoot: RUN_ROOT } };
  const timedOut: MatrixTestRun = { kind: "timed-out", elapsedMs: 10 };
  const unstartable: MatrixTestRun = { kind: "spawn-failed", message: "ENOENT" };

  const plan = (): MutationPlan => {
    const planned = mutationPlan({ ownerPath: "src/owner.ts", ownerText: OWNER_TEXT, changedLines: new Set([2]), cap: MUTANT_CAP_PER_INVARIANT });
    if (!planned.ok) throw new Error("fixture owner does not parse");
    return planned.value;
  };

  const TIMING: RunTiming = { longestRunMs: 240_000, now: () => 0 };

  /** A fake port over `script`, one run per call, recording each call's owner variant. */
  function scripted(script: readonly MatrixTestRun[]): Readonly<{ run: RunMatrixTest; asked: readonly OwnerVariant[] }> {
    const asked: OwnerVariant[] = [];
    return {
      asked,
      run: async (owner) => {
        const next = script[asked.length];
        asked.push(owner);
        if (next === undefined) throw new Error("runPlan ran more matrix tests than the script holds");
        return next;
      },
    };
  }

  it("runs the baseline first and then every mutant's text in plan order", async () => {
    const mutations = plan();
    expect(mutations.mutants.length).toBeGreaterThan(1);
    const port = scripted([green, ...mutations.mutants.map(() => red)]);
    const evidence = await runPlan(port.run, MATRIX, OWNER_TEXT, mutations, TIMING);
    expect(port.asked).toEqual([
      { kind: "baseline" },
      ...mutations.mutants.map((mutant) => ({ kind: "mutant", text: applyMutant(OWNER_TEXT, mutant) })),
    ]);
    expect(evidence).toMatchObject({ kind: "owner-changed", baseline: { kind: "green" } });
    if (evidence.kind !== "owner-changed") return;
    expect(evidence.results.map(({ outcome }) => outcome.kind)).toEqual(mutations.mutants.map(() => "killed"));
  });

  it("with no plan (the owner is unchanged in the Wave) runs the baseline alone", async () => {
    const port = scripted([green]);
    expect(await runPlan(port.run, MATRIX, OWNER_TEXT, null, TIMING)).toEqual({ kind: "owner-unchanged", baseline: { kind: "green" } });
    expect(port.asked).toEqual([{ kind: "baseline" }]);
  });

  it.each([
    ["red", red, "red"],
    ["timed out", timedOut, "infrastructure"],
    ["unstartable", unstartable, "infrastructure"],
  ] as const)("a %s baseline runs no mutant", async (_case, baseline, kind) => {
    const port = scripted([baseline]);
    const evidence = await runPlan(port.run, MATRIX, OWNER_TEXT, plan(), TIMING);
    expect(evidence).toMatchObject({ kind: "owner-changed", baseline: { kind }, results: [] });
    expect(port.asked).toEqual([{ kind: "baseline" }]);
  });

  it("a timed-out mutant is a kill, never infrastructure", async () => {
    const mutations = plan();
    const port = scripted([green, ...mutations.mutants.map(() => timedOut)]);
    const evidence = await runPlan(port.run, MATRIX, OWNER_TEXT, mutations, TIMING);
    if (evidence.kind !== "owner-changed") throw new Error(JSON.stringify(evidence));
    expect(evidence.results.map(({ outcome }) => outcome.kind)).toEqual(mutations.mutants.map(() => "timed-out"));
  });

  it("lets the baseline take the runner's whole limit, and each mutant three times what the baseline took (ADR-0172)", async () => {
    const mutations = plan();
    const limits: number[] = [];
    let clock = 5;
    const run: RunMatrixTest = async (owner, limitMs) => {
      limits.push(limitMs);
      clock += 20_000;
      return owner.kind === "baseline" ? green : red;
    };
    await runPlan(run, MATRIX, OWNER_TEXT, mutations, { longestRunMs: 240_000, now: () => clock });
    expect(limits).toEqual([240_000, ...mutations.mutants.map(() => 60_000)]);
  });

  it("the first infrastructure failure among the mutants ends the run", async () => {
    const mutations = plan();
    const port = scripted([green, red, unstartable, red]);
    const evidence = await runPlan(port.run, MATRIX, OWNER_TEXT, mutations, TIMING);
    expect(evidence).toMatchObject({ kind: "infrastructure", failure: { kind: "spawn-failed" } });
    expect(port.asked).toHaveLength(3);
  });
});

describe("runOwnerVerification over a Java family (issue #254)", () => {
  it("AS-007: a Java owner under a Java matrix test that imports it is covered and every Java mutant is killed", async () => {
    const repo = buildJava();
    const observation = await verify(repo);
    const verdict = onlyVerdict(observation);
    expect(verdict).toMatchObject({
      invariant: JAVA_OWNER_FIXTURE.invariant,
      owner: JAVA_OWNER_FIXTURE.owner,
      matrixTest: JAVA_OWNER_FIXTURE.matrixTests.discriminating,
      coverage: { kind: "covered" },
      // condition-negation, comparison-flip, logical-swap, the boolean-literal
      // flip of `true` and its return-value replacement `!(true)`, on the Wave's
      // changed lines; every one re-parses as Java.
      mutation: { kind: "verified", generated: 5, killed: 5, timedOut: 0, invalid: 0, survivors: [], unmutated: 0, ownerChangedInWave: true },
    });
    const launches = repo.runnerLaunches();
    expect(launches).toHaveLength(6);
    expect(launches[0]?.files).toEqual([JAVA_OWNER_FIXTURE.matrixTests.discriminating]);
    expect(launches[0]?.owner).toBe(repo.ownerDigest);
    for (const launch of launches.slice(1)) expect(launch.owner).not.toBe(repo.ownerDigest);
  }, TIMEOUT_MS);

  it("AS-008: a red Java baseline runs zero mutants and is the red-baseline verdict, never a survivor", async () => {
    const repo = buildJava({ runner: "red" });
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.coverage).toEqual({ kind: "covered" });
    expect(verdict.mutation).toMatchObject({ kind: "red-baseline" });
    expect(repo.runnerLaunches()).toHaveLength(1);
  }, TIMEOUT_MS);

  it("a Java matrix test that reaches no due path is coverage-missing, never a parse failure", async () => {
    const repo = buildJava();
    const matrixTest = JAVA_OWNER_FIXTURE.matrixTests.discriminating;
    writeFileSync(join(repo.root, matrixTest), "package dk.example.decision;\n\n// fixture-runner: discriminating\n\nfinal class GatedDecisionTest {\n  void nothing() { assert true; }\n}\n");
    // The same-package owner is still reachable by name only while the test uses it; dropping every use drops the reach.
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.coverage).toMatchObject({ kind: "missing", paths: [JAVA_OWNER_FIXTURE.owner, ...JAVA_OWNER_FIXTURE.siblings] });
  }, TIMEOUT_MS);

  it("a Java family neither reads nor is blocked by a tsconfig, whose paths are a TypeScript concern", async () => {
    const repo = buildJava();
    writeFileSync(join(repo.root, "tsconfig.json"), "{ \"compilerOptions\": { \"paths\": ");
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.coverage).toEqual({ kind: "covered" });
  }, TIMEOUT_MS);

  it("reports a due Java sibling the workspace does not have as missing, never as covered by its name", async () => {
    const repo = buildJava();
    rmSync(join(repo.root, JAVA_OWNER_FIXTURE.siblings[0]!));
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.coverage).toMatchObject({ kind: "missing", paths: [JAVA_OWNER_FIXTURE.siblings[0]] });
  }, TIMEOUT_MS);

  it("FR-016: a Java owner the grammar cannot parse is the owner-unparseable infrastructure failure, and no matrix test runs", async () => {
    const repo = buildJava();
    writeFileSync(join(repo.root, JAVA_OWNER_FIXTURE.owner), "package dk.example.decision;\n\npublic final class GatedDecision {\n  public static boolean blocks( {\n}\n");
    const verdict = onlyVerdict(await verify(repo));
    expect(verdict.mutation).toMatchObject({
      kind: "infrastructure",
      failure: { kind: "owner-unparseable", detail: expect.stringContaining("Java parsing failed") },
    });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);

  it("refuses a Kotlin owner as unsupported-language, never as a parse failure of a language it never read", async () => {
    const repo = buildJava();
    const graph = repo.manager.load() as StampedGraph;
    const kotlin = "billing/src/main/kotlin/dk/example/decision/Gated.kt";
    mkdirSync(join(repo.root, "billing/src/main/kotlin/dk/example/decision"), { recursive: true });
    writeFileSync(join(repo.root, kotlin), "package dk.example.decision\n\nobject Gated\n");
    // A broken tsconfig beside the mixed family must not mask the language refusal.
    writeFileSync(join(repo.root, "tsconfig.json"), "{ \"compilerOptions\": { \"paths\": ");
    const obligation = ownerObligation({
      invariant: JAVA_OWNER_FIXTURE.invariant,
      title: "Only a verified member is admitted",
      statement: null,
      owner: kotlin,
      siblings: [],
      matrixTest: JAVA_OWNER_FIXTURE.matrixTests.discriminating,
      mutation: { kind: "verify" },
    });
    const owed = owedOf(graph.owner_obligations, [obligation]);
    // The Wave must list the owner, or the run has no mutation half to plan.
    const listed: StampedGraph = { ...graph, tasks: graph.tasks.map((task, index) => (index === 0 ? { ...task, file_list: [kotlin] } : task)) };
    const verdict = onlyVerdict(await verify(repo, { graph: listed, owed }));
    expect(verdict.coverage).toMatchObject({ kind: "infrastructure", failure: { kind: "unsupported-language" } });
    expect(verdict.mutation).toMatchObject({ kind: "infrastructure", failure: { kind: "unsupported-language" } });
    expect(repo.runnerLaunches()).toEqual([]);
  }, TIMEOUT_MS);
});
