/**
 * A first review's roster follows what the Task's reviewed scope holds
 * (ADR-0114, loom#285): a Task whose scope holds only documents is not issued
 * `pr-test-analyzer`, from the first Wave Gate on, through the same file
 * classifier the re-review narrowing (ADR-0094) uses. A run installed before
 * the rule keeps the roster it was issued.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import fc from "fast-check";
import {
  ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS,
  BASE_WAVE_REVIEW_AGENTS,
  carriesArchitectureLens,
  carriesTestCoverage,
  DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS,
  DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS,
  parseNarrowedWaveReviewRoster,
  parseWaveReviewRoster,
  waveReviewRoster,
  type WaveReviewRoster,
  type WaveReviewRosterReasons,
} from "../../src/core/agent-catalog-projections";
import type { CurrentAcceptedReviewAuthority, ReviewNarrowing } from "../../src/core/findings-shape";
import { WAVE_REVIEWER_PROTOCOL_V4 } from "../../src/core/reviewer-contract";
import { reviewedWorkspaceObservation, type ReviewedWorkspaceObservation } from "../../src/core/reviewed-workspace";
import { acceptedSubjectDigest, subjectDigestOf } from "../../src/core/review-subject";
import { waveFrozenSource } from "../../src/core/wave-frozen-source";
import type { NarrowedTaskReview } from "../../src/core/wave-gate-program";
import {
  derivedWaveTaskReview,
  issuedWaveReviewRosters,
  reviewChangeOf,
  reviewedScopeClassOf,
  taskReviewScope,
  waveReviewSubjects,
  waveRunRosterProblem,
  waveTaskReviewRoster,
  waveTaskReviewRosters,
} from "../../src/core/wave-review-authority";
import { parseNarrowedReviews } from "../../src/core/wave-review-carry-audit";
import { runIssuance, WHOLE_ISSUANCE } from "../../src/core/wave-review-carry-plan";
import { planReviewRoles, type BasisPacketView } from "../../src/core/wave-review-roles";
import type { Task, TaskCommonMetadata } from "../../src/types";
import type { ReviewContextFacts } from "../../src/core/review-change";
import { value } from "../fixtures/parse-result";
import { mixedManifest, SCRIPTS } from "../fixtures/second-toolchain";
import { frozenManifestWith } from "../fixtures/skeleton-builders";
import { graphFixture, satisfiedProof, taskFixture } from "../fixtures/task-lifecycle";
import { NO_WAVE_PLAN } from "../fixtures/wave-plan";

const V4 = WAVE_REVIEWER_PROTOCOL_V4;
const DIGEST_A = "a".repeat(64);
const PACKET = "1".repeat(64);

/** An implemented Task of Wave 1 that declared and wrote exactly `files`. */
const implemented = (id: string, files: readonly string[], extra: Partial<TaskCommonMetadata> = {}): Task => taskFixture({
  id, description: `${id} work`, agent: "code-implementer-agent", wave: 1, depends_on: [], status: "implemented",
  proof: satisfiedProof(files), file_list: [...files], files_modified: [...files], spec_anchors: [], spec_contributions: [],
  test_result: { verdict: "trusted-pass" }, review_generation: 1, review_status: "pending", findings: [],
  critical_findings: [], advisory_findings: [], ...extra,
});

/** The adr-writer-agent Task of loom#285's Wave 9: one decision record, nothing else. */
const adrTask = (id: string, extra: Partial<TaskCommonMetadata> = {}): Task =>
  implemented(id, [`docs/adr/ADR-00${id.slice(1).padStart(2, "0")}-a-decision.md`], { agent: "adr-writer-agent", ...extra });

const rosterOf = (task: Task) => {
  const review = waveTaskReviewRoster(graphFixture([task]), 2, task);
  if (review.kind !== "roster") throw new Error(`fixture Task ${task.id} must be reviewed`);
  return review.roster;
};

describe("the Wave review rosters are closed, and a document scope's drops only pr-test-analyzer", () => {
  it("a document scope's roster is the base roster without pr-test-analyzer, in the same order", () => {
    expect(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS).toEqual(BASE_WAVE_REVIEW_AGENTS.filter((role) => role !== "pr-test-analyzer"));
    expect(DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS)
      .toEqual(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS.filter((role) => role !== "pr-test-analyzer"));
  });

  it("the four rosters are the role table under each combination of reasons, in table order", () => {
    expect(BASE_WAVE_REVIEW_AGENTS).toEqual(
      ["code-reviewer", "silent-failure-hunter", "pr-test-analyzer", "type-design-analyzer", "comment-analyzer"]);
    expect(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS).toEqual([...BASE_WAVE_REVIEW_AGENTS, "architecture-tech-lead"]);
    expect(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS).toEqual(
      ["code-reviewer", "silent-failure-hunter", "type-design-analyzer", "comment-analyzer"]);
    expect(DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS).toEqual([...DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS, "architecture-tech-lead"]);
    for (const roster of [BASE_WAVE_REVIEW_AGENTS, ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS,
      DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS, DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS]) {
      expect(Object.isFrozen(roster)).toBe(true);
    }
  });

  it("the roster type the table derives is exactly the four ordered rosters", () => {
    expectTypeOf(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS)
      .toEqualTypeOf<readonly ["code-reviewer", "silent-failure-hunter", "type-design-analyzer", "comment-analyzer"]>();
    expectTypeOf(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS).toEqualTypeOf<readonly [
      "code-reviewer", "silent-failure-hunter", "pr-test-analyzer", "type-design-analyzer", "comment-analyzer", "architecture-tech-lead",
    ]>();
    expectTypeOf<WaveReviewRoster>().toEqualTypeOf<
      | typeof BASE_WAVE_REVIEW_AGENTS
      | typeof ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS
      | typeof DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS
      | typeof DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS
    >();
  });

  it.each([
    [{ ownerMap: false, contractSurface: false, testCoverage: "scope-holds-behaviour" }, BASE_WAVE_REVIEW_AGENTS],
    [{ ownerMap: true, contractSurface: false, testCoverage: "scope-holds-behaviour" }, ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
    [{ ownerMap: false, contractSurface: true, testCoverage: "scope-holds-behaviour" }, ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
    [{ ownerMap: false, contractSurface: false, testCoverage: "pre-rule-run-issued-with-it" }, BASE_WAVE_REVIEW_AGENTS],
    [{ ownerMap: true, contractSurface: true, testCoverage: "pre-rule-run-issued-with-it" }, ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
    [{ ownerMap: false, contractSurface: false, testCoverage: null }, DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS],
    [{ ownerMap: true, contractSurface: false, testCoverage: null }, DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
    [{ ownerMap: true, contractSurface: true, testCoverage: null }, DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
  ] as const)("waveReviewRoster(%j)", (reasons, roster) => {
    expect(waveReviewRoster(reasons)).toBe(roster);
  });

  const reasons = fc.record<WaveReviewRosterReasons>({
    ownerMap: fc.boolean(),
    contractSurface: fc.boolean(),
    testCoverage: fc.constantFrom("scope-holds-behaviour", "pre-rule-run-issued-with-it", null),
  });

  it("property: every derived roster parses back as itself, so the parser's closed set is the derivation's", () => {
    fc.assert(fc.property(reasons, (held) => {
      const roster = waveReviewRoster(held);
      expect(parseWaveReviewRoster([...roster])).toBe(roster);
    }));
  });

  it("a list that is no derived roster does not parse", () => {
    expect(parseWaveReviewRoster(["comment-analyzer"])).toBeNull();
    expect(parseWaveReviewRoster([...DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS].reverse())).toBeNull();
    expect(parseWaveReviewRoster([...BASE_WAVE_REVIEW_AGENTS, "pr-test-analyzer"])).toBeNull();
    expect(parseWaveReviewRoster("code-reviewer")).toBeNull();
    expect(parseWaveReviewRoster(undefined)).toBeNull();
  });

  it("property: a roster holds pr-test-analyzer exactly when its reasons owe test coverage, and carries each reason back", () => {
    fc.assert(fc.property(reasons, (held) => {
      const roster = waveReviewRoster(held);
      const roles: readonly string[] = roster;
      const lens = held.ownerMap || held.contractSurface;
      expect(roles.includes("pr-test-analyzer")).toBe(held.testCoverage !== null);
      expect(roles.includes("architecture-tech-lead")).toBe(lens);
      expect(carriesTestCoverage(roster)).toBe(held.testCoverage !== null);
      expect(carriesArchitectureLens(roster)).toBe(lens);
      expect(roles.filter((role) => role !== "pr-test-analyzer" && role !== "architecture-tech-lead"))
        .toEqual(["code-reviewer", "silent-failure-hunter", "type-design-analyzer", "comment-analyzer"]);
      if (lens) expect(roles.at(-1)).toBe("architecture-tech-lead");
    }));
  });
});

describe("a first Wave review derives its roster from the Task's classified scope", () => {
  it("loom#285: an adr-writer-agent Task with one decision record is not issued pr-test-analyzer", () => {
    expect(rosterOf(adrTask("T1"))).toEqual(
      ["code-reviewer", "silent-failure-hunter", "type-design-analyzer", "comment-analyzer"]);
  });

  it("loom#285: thirteen decision-record Tasks issue 52 reviewer requests plus spec-check, not 66", () => {
    const tasks = Array.from({ length: 13 }, (_, index) => adrTask(`T${index + 1}`));
    const graph = graphFixture(tasks);
    const rosters = value(waveTaskReviewRosters(graph, 2, tasks.map(({ id }) => id)));
    const subjects = waveReviewSubjects(issuedWaveReviewRosters(rosters, {}));
    expect(subjects).toHaveLength(1 + 13 * 4);
    expect(subjects.some(({ role }) => role === "pr-test-analyzer")).toBe(false);
  });

  it.each([
    ["source only", ["src/a.ts"]],
    ["tests only", ["src/a.test.ts"]],
    ["source and docs", ["src/a.ts", "docs/a.md"]],
    ["tests and docs", ["src/a.test.ts", "docs/a.md"]],
    ["a config file", ["package.json"]],
    ["docs and a config file", ["docs/a.md", "config/app.yaml"]],
  ] as const)("%s is issued the base five", (_label, files) => {
    expect(rosterOf(implemented("T1", files))).toBe(BASE_WAVE_REVIEW_AGENTS);
  });

  it("a file the Task wrote beyond its declared list counts: a documents Task that wrote source owes test coverage", () => {
    expect(rosterOf(adrTask("T1", { files_modified: ["docs/adr/ADR-0001-a-decision.md", "src/a.ts"] })))
      .toBe(BASE_WAVE_REVIEW_AGENTS);
  });

  it("the rule is the file classes, not the Agent: a code Agent's documents-only Task drops pr-test-analyzer too", () => {
    expect(rosterOf(implemented("T1", ["README.md", "docs/guide.md"]))).toBe(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS);
  });

  it("the frozen Test-File Classification decides what a test file is", () => {
    const task = implemented("T1", ["docs/a.check.md"]);
    expect(reviewedScopeClassOf(graphFixture([task]), task)).toBe("documents");
    expect(rosterOf(task)).toBe(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS);
    const suffixed = { ...graphFixture([task]), verification_manifest: frozenManifestWith([".check.md"]) };
    expect(reviewedScopeClassOf(suffixed, task)).toBe("behaviour");
    expect(waveTaskReviewRoster(suffixed, 2, task)).toEqual({ kind: "roster", roster: BASE_WAVE_REVIEW_AGENTS });
  });

  it("a toolchain's own suffixes decide beneath its directory, for a first review and a re-review (ADR-0207)", () => {
    const underChecks = { verification_manifest: mixedManifest({ toolchains: [{ ...SCRIPTS, testFileSuffixes: [".test.ts", ".check.md"] }] }) };
    expect(reviewedScopeClassOf(underChecks, implemented("T1", ["scripts/a.check.md"]))).toBe("behaviour");
    expect(reviewedScopeClassOf(underChecks, implemented("T1", ["docs/a.check.md"]))).toBe("documents");

    const context: ReviewContextFacts = {
      description: "T1 work", agent: "code-implementer-agent", planContext: null, specAnchors: [], specContributions: [], declaredFiles: [],
      planFile: null, ownerMap: { kind: "observed", text: null }, contractSurface: { kind: "observed", text: null }, settledTypes: null,
    };
    const holding = (path: string, text: string) => ({ files: [{ path, content: { kind: "text" as const, text } }], context });
    const classesOf = (path: string) => reviewChangeOf(underChecks, holding(path, "let a = 1;\n"), holding(path, "let a = 2;\n"));
    expect(classesOf("scripts/a.test.ts")).toEqual({ kind: "changed", classes: ["test"] });
    expect(classesOf("web/a.test.ts")).toEqual({ kind: "changed", classes: ["code"] });
  });

  it("the start's plan issues a fresh documents Task its derived roster, which the Subject Digest derivation shares", () => {
    const task = adrTask("T1");
    const graph = graphFixture([task]);
    expect(planReviewRoles({ graph, taskIds: ["T1"], carried: new Set(), freshReview: false, workspaces: [], bases: new Map(), plan: NO_WAVE_PLAN }))
      .toEqual([{ taskId: "T1", kind: "full", roster: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS, reason: { kind: "no-basis" } }]);
    expect(derivedWaveTaskReview(graph, 2, task)).toMatchObject({ kind: "roster", roster: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS });
  });
});

describe("a re-review narrows from the documents roster as from any derived roster", () => {
  const observe = (task: Task, body: string): ReviewedWorkspaceObservation => {
    const scope = taskReviewScope(task);
    return value(reviewedWorkspaceObservation(task.id, scope, scope.map((path) => ({ path, bytes: Buffer.from(body) }))));
  };
  const basisView = (task: Task, roles: readonly string[]): BasisPacketView => ({
    runId: "run.previous", packetId: PACKET, roles, frozenSource: waveFrozenSource(observe(task, "# Decision\n")),
    task: { id: task.id, description: task.description, agent: task.agent, reviewGeneration: 0, planContext: null,
      specAnchors: [], specContributions: [], declaredFiles: task.file_list ?? [], modifiedFiles: task.files_modified ?? [],
      proof: null, testResult: null, priorFindings: [] },
    planFile: null, ownerMap: null, contractSurface: null, settledTypes: null,
  });

  it("a doc edit after a narrowed basis of the documents roster issues comment-analyzer: the basis showed no lens section by construction", () => {
    const task = adrTask("T1");
    const bytes = observe(task, "# Decision\n");
    const narrowing: ReviewNarrowing = { from: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS, change: ["doc"],
      basis: { run_id: "run.older", authority_digest: DIGEST_A, packet_id: PACKET, head_sha: DIGEST_A } };
    const basis: CurrentAcceptedReviewAuthority = { generation: 0, packet_id: PACKET, head_sha: bytes.headSha, scope: bytes.scope,
      run_id: "run.previous", authority_digest: DIGEST_A, reviewer_protocol: V4, narrowing,
      subject_digest: acceptedSubjectDigest(subjectDigestOf(task.id), task), sealed_plan: NO_WAVE_PLAN };
    const reopened: Task = { ...task, review_basis: basis };
    const plan = planReviewRoles({ graph: graphFixture([reopened]), taskIds: ["T1"], carried: new Set(), freshReview: false, plan: NO_WAVE_PLAN,
      workspaces: [observe(reopened, "# Decision, revised\n")],
      bases: new Map([["T1", { ok: true, value: basisView(reopened, ["comment-analyzer"]) }]]) });
    expect(plan).toMatchObject([{ kind: "narrowed",
      review: { roster: ["comment-analyzer"], from: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS, change: ["doc"] } }]);
  });

  it("the registration parses a narrowing decided from the documents roster", () => {
    const roster = parseNarrowedWaveReviewRoster(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS, ["comment-analyzer"]);
    if (roster === null) throw new Error("comment-analyzer must narrow the documents roster");
    const narrowed: NarrowedTaskReview = { taskId: "T1", roster, from: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS, change: ["doc"],
      basis: { runId: "run.previous", authorityDigest: DIGEST_A, packetId: PACKET, headSha: DIGEST_A } };
    expect(parseNarrowedReviews([narrowed])).toEqual({ ok: true, value: [narrowed] });
  });
});

describe("a Review Run installed before the rule keeps the roster it was issued", () => {
  const slot = (agent: string, index: number) =>
    ({ agent, slot_id: `wave-slot:${index}`, attempted: 1 as const, request_id: `wave-request:${index}:1`, context_digest: "c".repeat(64) });
  const run = (agents: readonly string[], narrowing?: ReviewNarrowing) => ({
    expected_agents: agents as unknown as readonly [string, ...string[]],
    slot_authority: agents.map(slot) as unknown as readonly [ReturnType<typeof slot>, ...ReturnType<typeof slot>[]],
    ...(narrowing === undefined ? {} : { narrowing }),
  });
  const installedWith = (agents: readonly string[], narrowing?: ReviewNarrowing): Task =>
    ({ ...adrTask("T1"), review_run: { ...run(agents, narrowing), reviewer_protocol: V4, generation: 1, packet_id: PACKET,
      head_sha: "b".repeat(40), prior_finding_ids: [], evidence: [], workspace_scope: ["docs/adr/ADR-0001-a-decision.md"],
      workspace_head_sha: DIGEST_A, wave_gate_run_id: "run.current", wave_gate_authority_digest: DIGEST_A } });

  it("a documents Task's whole five-reviewer run settles as issued", () => {
    const task = installedWith(BASE_WAVE_REVIEW_AGENTS);
    const graph = graphFixture([task]);
    expect(waveTaskReviewRoster(graph, 2, task)).toEqual({ kind: "roster", roster: BASE_WAVE_REVIEW_AGENTS });
    expect(waveRunRosterProblem(graph, 2, task, task.review_run!, WHOLE_ISSUANCE)).toBeNull();
  });

  it("a documents Task's run narrowed from the base five settles as issued", () => {
    const narrowing: ReviewNarrowing = { from: BASE_WAVE_REVIEW_AGENTS, change: ["doc"],
      basis: { run_id: "run.previous", authority_digest: DIGEST_A, packet_id: PACKET, head_sha: DIGEST_A } };
    const task = installedWith(["comment-analyzer"], narrowing);
    const graph = graphFixture([task]);
    expect(waveRunRosterProblem(graph, 2, task, task.review_run!, runIssuance(task.review_run!))).toBeNull();
  });

  it("a run issued under the rule is held to the documents roster; any other part of it is refused", () => {
    const task = installedWith(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS);
    const graph = graphFixture([task]);
    expect(waveTaskReviewRoster(graph, 2, task)).toEqual({ kind: "roster", roster: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS });
    expect(waveRunRosterProblem(graph, 2, task, task.review_run!, WHOLE_ISSUANCE)).toBeNull();
    expect(waveRunRosterProblem(graph, 2, task, run(["code-reviewer"]), WHOLE_ISSUANCE))
      .toMatchObject({ kind: "expected-agents-differ", roster: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS });
  });

  it("a run whose recorded derivation is no derived roster gives no pre-rule reason, so it is refused, not settled", () => {
    const narrowing: ReviewNarrowing = { from: ["pr-test-analyzer", "code-reviewer"], change: ["doc"],
      basis: { run_id: "run.previous", authority_digest: DIGEST_A, packet_id: PACKET, head_sha: DIGEST_A } };
    const task = installedWith(["code-reviewer"], narrowing);
    const graph = graphFixture([task]);
    expect(waveTaskReviewRoster(graph, 2, task)).toEqual({ kind: "roster", roster: DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS });
    expect(waveRunRosterProblem(graph, 2, task, task.review_run!, runIssuance(task.review_run!))).not.toBeNull();
  });

  it("a fresh documents Task, with no run installed, derives the documents roster whatever ran before", () => {
    const { review_run: _installed, ...fresh } = installedWith(BASE_WAVE_REVIEW_AGENTS);
    expect(rosterOf(fresh)).toBe(DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS);
  });
});
