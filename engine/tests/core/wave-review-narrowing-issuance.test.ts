/**
 * Issuing a narrowed review (ADR-0094) through batch preparation, the locked
 * install and an exhausted-run restart: the owner of every issued prior
 * Finding on the derived roster is issued with it, and a restart's
 * replacement keeps each Task's narrowed roster, while the plan is the one the
 * reviews it rests on were sealed to (loom#237).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BASE_WAVE_REVIEW_AGENTS, parseNarrowedWaveReviewRoster } from "../../src/core/agent-catalog-projections";
import type { CurrentAcceptedReviewAuthority, CurrentReviewRun, Finding } from "../../src/core/findings-shape";
import { captureKey } from "../../src/core/harness-capture";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { REVIEWER_PROTOCOL_V6, WAVE_REVIEWER_PROTOCOL_V5, type ReviewerProtocolDescriptor } from "../../src/core/reviewer-contract";
import type { NarrowedTaskReview, RegisteredWaveGateProgram } from "../../src/core/wave-gate-program";
import { acceptedSubjectDigest, subjectDigestOf } from "../../src/core/review-subject";
import { prepareExhaustedWaveGateRestart, sameRestartRegistration } from "../../src/core/wave-gate-replacement";
import { prepareWaveReviewBatch, taskReviewScope } from "../../src/core/wave-review-authority";
import { installWaveReviewRunsTransition } from "../../src/core/wave-review-issuance";
import { observeWaveSpecCheckDocuments } from "../../src/orchestration/wave-spec-check-documents";
import type { Task, TaskGraph } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { exhaustedAtLastSlot } from "../fixtures/exhausted-review-run";
import { findingId } from "../fixtures/finding-id";
import { value } from "../fixtures/parse-result";
import { observedWorkspace } from "../fixtures/reviewed-workspace";
import { CANONICAL_SPEC } from "../fixtures/spec-index-fixture";
import { activeWaveGateFixture, fileOf, protectedGraphFixture, siblingTaskFixture } from "../fixtures/task-lifecycle";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { wavePlan } from "../fixtures/wave-plan";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const PLAN = ".claude/plans/2026-11-18-narrowing.md";
const PLAN_TEXT = "# Plan: narrowing\n";
const SPEC = ".claude/plans/spec.md";
const RUN = value(parseOrchestrationRunId("run.narrowing"));
const DIGEST = "b".repeat(64);

const ownedBy = (agent: string): Finding =>
  ({ id: findingId(`${agent}-1`), agent, severity: "advisory", file: fileOf("T1"), line: 1, claim: `${agent} said so` });

/** The acceptance `narrowedTo` measures against, sealed to the plan as `documents` observes it. */
const BASIS: CurrentAcceptedReviewAuthority = {
  generation: 0, packet_id: DIGEST, head_sha: DIGEST, scope: [fileOf("T1")], run_id: "run.basis", authority_digest: DIGEST,
  reviewer_protocol: REVIEWER_PROTOCOL_V6, subject_digest: acceptedSubjectDigest(subjectDigestOf("T1"), {}), sealed_plan: wavePlan(PLAN, PLAN_TEXT),
};

/** T1, implemented, holding `findings`. */
const taskHolding = (findings: readonly Finding[]): Task => siblingTaskFixture({
  id: "T1", status: "implemented", spec_anchors: [], spec_contributions: [], files_modified: [fileOf("T1")],
  test_result: { verdict: "trusted-pass" }, new_tests_written: true, new_test_evidence: "a test", review_status: "pending",
  findings: [...findings], critical_findings: [], advisory_findings: findings.map(({ claim }) => claim),
});

/** T1 narrowed to `roles` against a basis the batch does not read. */
const narrowedTo = (roles: readonly string[]): NarrowedTaskReview => {
  const roster = parseNarrowedWaveReviewRoster(BASE_WAVE_REVIEW_AGENTS, roles);
  if (roster === null) throw new Error("fixture roles must narrow the base five");
  return { taskId: "T1", roster, from: BASE_WAVE_REVIEW_AGENTS, change: ["comment"],
    basis: { runId: "run.basis", authorityDigest: DIGEST, packetId: DIGEST, headSha: DIGEST } };
};

const registrationNarrowing = (
  roles: readonly string[], reviewerProtocol: ReviewerProtocolDescriptor = REVIEWER_PROTOCOL_V6,
): RegisteredWaveGateProgram => ({
  schemaVersion: 2, reviewerProtocol, kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"],
  authorityDigest: value(parseArtifactDigest(DIGEST)), narrowedReviews: [narrowedTo(roles)],
});

/** `task` in its protected graph, reopened over `basis`. */
const graphHolding = (task: Task, basis = BASIS): TaskGraph => {
  const graph = protectedGraphFixture({
    spec_trace_version: 2, current_phase: "execute", verification_manifest: preI6DefaultVerificationManifest(), current_wave: 1, phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: PLAN, wave_gates: {}, executing_tasks: [], tasks: [task],
    active_wave_gate: activeWaveGateFixture({ runId: RUN, wave: 1, authorityDigest: DIGEST }),
  });
  return { ...graph, tasks: graph.tasks.map((held) => ({ ...held, review_basis: basis })) };
};

/** The observed plan and, when `specFile` names one, the canonical specification. */
function documents(specFile: string | null = null, planText = PLAN_TEXT) {
  const root = canonicalTempDir("loom-narrowing-issuance-");
  roots.push(root);
  mkdirSync(join(root, ".claude", "plans"), { recursive: true });
  writeFileSync(join(root, PLAN), planText);
  if (specFile !== null) writeFileSync(join(root, specFile), CANONICAL_SPEC);
  return observeWaveSpecCheckDocuments({ specFile, planFile: PLAN, projectBoundary: { kind: "state-layout", root } });
}

const workspace = (task: Task) => {
  const scope = taskReviewScope(task);
  return observedWorkspace("T1", scope, scope.map((path) => ({ path, bytes: Buffer.from(`// ${path}\n`) })));
};

const prepare = (graph: TaskGraph, registration: RegisteredWaveGateProgram, run = RUN, specFile: string | null = null, planText = PLAN_TEXT) =>
  prepareWaveReviewBatch(run, { ...registration, input: { wave: 1 } }, graph, 1, [workspace(graph.tasks[0]!)], documents(specFile, planText));

const EDITED_TEXT = "# Plan: narrowing, edited\n";
/** `record` as an engine before the plan was sealed wrote it. */
const unsealed = <R extends object>(record: R): R => {
  const { sealed_plan: _sealed, ...rest } = record as R & { sealed_plan?: unknown };
  return rest as unknown as R;
};

/** The first install of `registration`'s batch over `graph`, prepared and installed while the plan holds `planText`. */
const install = (graph: TaskGraph, registration: RegisteredWaveGateProgram, planText = PLAN_TEXT) =>
  installWaveReviewRunsTransition(graph, {
    registration, batch: value(prepare(graph, registration, RUN, null, planText)), workspaces: [workspace(graph.tasks[0]!)],
    specCheckObservation: documents(null, planText),
  });

describe("a narrowed review is installed only over the plan its Review Basis read (loom#237)", () => {
  const registration = registrationNarrowing(["comment-analyzer"]);

  it("installs the narrowed roster while the plan is unchanged", () => {
    const installed = install(graphHolding(taskHolding([])), registration);
    expect(installed.ok ? installed.value.tasks[0]!.review_run?.expected_agents : installed.error.message).toEqual(["comment-analyzer"]);
  });

  it("refuses it when the plan was edited after the start narrowed it, and says what to do", () => {
    const installed = install(graphHolding(taskHolding([])), registration, EDITED_TEXT);
    expect(installed.ok ? "installed" : installed.error.message).toMatch(
      /^Task T1 was narrowed against the acceptance of run run\.basis, and the plan \S+ was edited since its review; this run is blocked: restore the plan as it was, or abandon the run and start again$/);
  });

  it("refuses it when the basis does not say which plan it read, which restoring the plan cannot mend", () => {
    const installed = install(graphHolding(taskHolding([]), unsealed(BASIS)), registration);
    expect(installed.ok ? "installed" : installed.error.message).toMatch(/nothing shows which plan it read; this run is blocked: abandon the run and start again$/);
  });

  it("refuses it when the Task holds no Review Basis at all", () => {
    const graph = graphHolding(taskHolding([]));
    const baseless = { ...graph, tasks: graph.tasks.map(({ review_basis: _basis, ...task }) => task as Task) };
    const installed = install(baseless, registration);
    expect(installed.ok ? "installed" : installed.error.message).toBe("Task T1 is narrowed, but holds no Review Basis");
  });

  it("leaves a narrowed run already installed alone, whatever its basis says: its reviewers are out", () => {
    const installed = value(install(graphHolding(taskHolding([])), registration));
    const older = { ...installed, tasks: installed.tasks.map((task) => ({ ...task, review_basis: unsealed(BASIS) })) };
    const replayed = install(older, registration);
    expect(replayed.ok ? replayed.value.tasks : replayed.error.message).toEqual(older.tasks);
  });
});

describe("batch preparation refuses a narrowed review that leaves a prior Finding without its owner", () => {
  it("refuses a narrowing that omits the owner of an issued prior Finding on the derived roster", () => {
    const graph = graphHolding(taskHolding([ownedBy("code-reviewer")]));
    expect(prepare(graph, registrationNarrowing(["comment-analyzer"]))).toEqual({ ok: false, error: {
      kind: "wave-review-preparation-rejected",
      message: "Task T1 narrowed review omits code-reviewer, the owner of prior Finding code-reviewer-1",
    } });
  });

  it("admits the same narrowing when the Task holds no such Finding, or its owner is on no roster", () => {
    expect(prepare(graphHolding(taskHolding([])), registrationNarrowing(["comment-analyzer"])).ok).toBe(true);
    expect(prepare(graphHolding(taskHolding([ownedBy("recovered-view")])), registrationNarrowing(["comment-analyzer"])).ok).toBe(true);
  });

  it("admits a narrowing that issues the owner", () => {
    const graph = graphHolding(taskHolding([ownedBy("code-reviewer")]));
    const batch = value(prepare(graph, registrationNarrowing(["code-reviewer", "comment-analyzer"])));
    expect(batch.subjects.map(({ role }) => role)).toEqual(["spec-check-invoker", "code-reviewer", "comment-analyzer"]);
  });
});

describe("the specification IDs a batch's packets list as citable (ADR-0182)", () => {
  /** What each packet of the batch lists, by role; null for a packet with no such section. */
  const citableByRole = (specFile: string | null, protocol: ReviewerProtocolDescriptor) => {
    const graph = { ...graphHolding(taskHolding([])), spec_file: specFile };
    const batch = value(prepare(graph, registrationNarrowing(["code-reviewer", "comment-analyzer"], protocol), RUN, specFile));
    return batch.packets.map(({ role, fixedContext }) => [role, fixedContext.filter(({ label }) => label === "citable-requirements")
      .map(({ bytes }) => JSON.parse(Buffer.from(bytes.valueOf()).toString("utf8")).ids)]);
  };
  const none = [["spec-check-invoker", []], ["code-reviewer", []], ["comment-analyzer", []]];

  it("lists every ID of the run's Spec Index to each Task reviewer of a v6 run, and to no spec check", () => {
    const ids = ["FR-001", "FR-002", "AS-001", "AS-002", "OOS-001"];
    expect(citableByRole(SPEC, REVIEWER_PROTOCOL_V6))
      .toEqual([["spec-check-invoker", []], ["code-reviewer", [ids]], ["comment-analyzer", [ids]]]);
  });

  it("lists none in a run without a Spec Index, or under an older protocol, whose packets keep their bytes", () => {
    expect(citableByRole(null, REVIEWER_PROTOCOL_V6)).toEqual(none);
    expect(citableByRole(SPEC, WAVE_REVIEWER_PROTOCOL_V5)).toEqual(none);
  });
});

describe("an exhausted restart of a narrowed Wave keeps each Task's narrowed roster", () => {
  /** Issue and install the narrowed batch, then exhaust its last slot after accepting the rest. */
  function exhaustedNarrowedRun(registration: RegisteredWaveGateProgram) {
    const graph = graphHolding(taskHolding([]));
    const batch = value(prepare(graph, registration));
    const installed = installWaveReviewRunsTransition(graph, {
      registration, batch, workspaces: [workspace(graph.tasks[0]!)], specCheckObservation: documents(),
    });
    if (!installed.ok) throw new Error(installed.error.message);
    const { run, last } = exhaustedAtLastSlot(installed.value.tasks[0]!.review_run);
    return { graph: { ...installed.value, tasks: [{ ...installed.value.tasks[0]!, review_run: run }] }, run, last };
  }

  it("inherits the narrowed reviews, and the replacement's Review Run keeps the narrowed roster and records the narrowing", () => {
    const registration = registrationNarrowing(["code-reviewer", "comment-analyzer"]);
    const { graph, run, last } = exhaustedNarrowedRun(registration);
    expect(run.expected_agents).toEqual(["code-reviewer", "comment-analyzer"]);
    const prepared = prepareExhaustedWaveGateRestart(graph, RUN, registration, "run.replacement", "/runs",
      new Set([captureKey(last.slot_id, 2)]), { workspaces: [workspace(graph.tasks[0]!)], plan: documents().authority.plan, issuedRosters: new Map() });
    if (!prepared.ok) throw new Error(prepared.message);
    expect(prepared.value.registration.narrowedReviews).toEqual(registration.narrowedReviews);

    const replacementRun = value(parseOrchestrationRunId("run.replacement"));
    const replacement = prepared.value.registration;
    const batch = value(prepare(prepared.value.graph, replacement, replacementRun));
    expect(batch.subjects.map(({ role }) => role)).toEqual(["spec-check-invoker", last.agent]);
    const rebuilt = installWaveReviewRunsTransition(prepared.value.graph, {
      registration: replacement, batch, workspaces: [workspace(graph.tasks[0]!)], specCheckObservation: documents(),
    });
    if (!rebuilt.ok) throw new Error(rebuilt.error.message);
    const rebuiltRun = rebuilt.value.tasks[0]!.review_run as CurrentReviewRun;
    expect(rebuiltRun.expected_agents).toEqual(["code-reviewer", "comment-analyzer"]);
    expect(rebuiltRun.narrowing).toEqual(run.narrowing);
  });

  /** A restart of an exhausted narrowed run whose Task was then changed by `change`, over the plan `planText`. */
  const restartOver = (planText: string, change: (task: Task) => Task) => {
    const registration = registrationNarrowing(["code-reviewer", "comment-analyzer"]);
    const { graph, last } = exhaustedNarrowedRun(registration);
    const changed = { ...graph, tasks: graph.tasks.map(change) };
    const prepared = prepareExhaustedWaveGateRestart(changed, RUN, registration, "run.replacement", "/runs", new Set([captureKey(last.slot_id, 2)]),
      { workspaces: [workspace(changed.tasks[0]!)], plan: documents(null, planText).authority.plan, issuedRosters: new Map() });
    if (!prepared.ok) throw new Error(prepared.message);
    return prepared.value;
  };

  it.each<[string, string, (task: Task) => Task, string]>([
    ["the plan was edited", EDITED_TEXT, (task) => task, "plan"],
    ["neither the run nor its basis says which plan it read", PLAN_TEXT,
      (task) => ({ ...task, review_run: unsealed(task.review_run!), review_basis: unsealed(BASIS) }), "plan-not-sealed"],
    ["the run does not say which plan it read", PLAN_TEXT, (task) => ({ ...task, review_run: unsealed(task.review_run!) }), "plan-not-sealed"],
    ["the basis does not say which plan it read", PLAN_TEXT, (task) => ({ ...task, review_basis: unsealed(BASIS) }), "drift"],
  ])("drops the narrowed reviews and issues the whole roster when %s (loom#237)", (_case, planText, change, reason) => {
    const { graph, registration, notCarried } = restartOver(planText, change);
    expect(registration.narrowedReviews).toBeUndefined();
    expect(notCarried.map(({ taskId, reason: { kind } }) => [taskId, kind])).toEqual([["T1", reason]]);
    const batch = value(prepare(graph, registration, value(parseOrchestrationRunId("run.replacement")), null, planText));
    expect(batch.subjects.map(({ role }) => role)).toEqual(["spec-check-invoker", ...BASE_WAVE_REVIEW_AGENTS]);
  });

  it("a replacement registration that differs only in its narrowed reviews is not the same restart registration", () => {
    const registration = registrationNarrowing(["code-reviewer", "comment-analyzer"]);
    const { graph, last } = exhaustedNarrowedRun(registration);
    const prepared = prepareExhaustedWaveGateRestart(graph, RUN, registration, "run.replacement", "/runs",
      new Set([captureKey(last.slot_id, 2)]), { workspaces: [workspace(graph.tasks[0]!)], plan: documents().authority.plan, issuedRosters: new Map() });
    if (!prepared.ok) throw new Error(prepared.message);
    const replacement = prepared.value.registration;
    expect(sameRestartRegistration(replacement, replacement)).toBe(true);
    expect(sameRestartRegistration(replacement, { ...replacement, narrowedReviews: [narrowedTo(["comment-analyzer"])] })).toBe(false);
    const { narrowedReviews: _dropped, ...unnarrowed } = replacement;
    expect(sameRestartRegistration(replacement, unnarrowed as RegisteredWaveGateProgram)).toBe(false);
  });
});
