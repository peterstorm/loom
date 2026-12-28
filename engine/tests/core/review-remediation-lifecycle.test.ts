import { satisfiedProof } from "../fixtures/task-lifecycle";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { z } from "zod/v4";
import { readFileSync } from "node:fs";
import {
  REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, REVIEWER_PAYLOAD_EXAMPLE_V2, REVIEWER_WIRE_CONTRACT_EXAMPLE_V6, WAVE_REVIEWER_PROTOCOL_V5,
  REVIEWER_PAYLOAD_LIMITS, reviewerDraftV2Schema, reviewerDraftV6Schema,
} from "../../src/core/reviewer-contract";
import { attributeFindings, claimsOfSeverity, preserveAcceptedReviewRunFindings, reviewRunError } from "../../src/core/findings";
import { storedNotAssessed } from "../fixtures/stored-not-assessed";
import type { CitedReviewRun, CitedReviewRunEvidence, CurrentReviewRun, UncitedReviewRunEvidence } from "../../src/core/findings-shape";

function currentLifecycleTask(generation: number, owner = "old-reviewer"): Task {
  const findings = attributeFindings([{ protocolVersion: 2, ...reviewerDraftV2Schema.parse({ ...REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0], file: "src/x.ts", claim: "  original\n assertion " }) }], owner);
  const run: CurrentReviewRun = { reviewer_protocol: REVIEWER_PROTOCOL_V2, generation, packet_id: PACKET, head_sha: HEAD,
    expected_agents: AGENTS, prior_finding_ids: findings.map(({ id }) => id), evidence: [],
    slot_authority: [{ agent: AGENTS[0], slot_id: "slot:first", attempted: 1, request_id: "request:first:1", context_digest: "c".repeat(64) },
      { agent: AGENTS[1], slot_id: "slot:second", attempted: 1, request_id: "request:second:1", context_digest: "d".repeat(64) }],
    workspace_scope: ["src/x.ts"], workspace_head_sha: "e".repeat(64), wave_gate_run_id: "run.current", wave_gate_authority_digest: "f".repeat(64),
  };
  return { ...reviewedTask(), review_generation: generation, findings, critical_findings: claimsOfSeverity(findings, "critical"), advisory_findings: [], review_run: run };
}

function currentEvidence(task: Task, agent: string, verdict: "still_present" | "resolved_by_remediation", count: number): UncitedReviewRunEvidence {
  const run = task.review_run;
  if (run?.reviewer_protocol === undefined) throw new Error("current fixture required");
  const slot = run.slot_authority.find((slot) => slot.agent === agent);
  if (slot === undefined) throw new Error("fixture slot missing");
  return { protocolVersion: 2, ...slot,
    prior_assessments: run.prior_finding_ids.map((finding_id) => ({ finding_id, verdict, reason: "  exact\n assessment " })),
    new_findings: Array.from({ length: count }, () => ({ protocolVersion: 2, severity: "advisory", file: null, line: null, claim: "  new\n assertion ", reason: " exact benefit " })),
  };
}

/** A slot's evidence whose ledger the engine completed: every prior ID recorded as not assessed (ADR-0110). */
function notAssessedEvidence(task: Task, agent: string): UncitedReviewRunEvidence {
  const judged = currentEvidence(task, agent, "still_present", 0);
  return { ...judged, prior_assessments: judged.prior_assessments.map(({ finding_id }) => storedNotAssessed(finding_id)) };
}

function reload(task: Task): Task {
  const parsed = parseTaskGraph(JSON.parse(JSON.stringify(graph(task))));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed));
  return parsed.value.tasks[0]!;
}

describe("a not_assessed ledger entry through staging, finalization and reload (ADR-0110)", () => {
  it("retires a Finding its owner resolved when another reviewer left it unassessed, and keeps the record in the resolution", () => {
    const task = currentLifecycleTask(3, AGENTS[0]);
    const staged = recordReviewRunEvidence(task, PACKET, 3, notAssessedEvidence(task, AGENTS[1]));
    if (!staged.ok) throw new Error(staged.error);
    const last = recordReviewRunEvidence(reload(staged.task), PACKET, 3, currentEvidence(staged.task, AGENTS[0], "resolved_by_remediation", 0));
    if (!last.ok) throw new Error(last.error);
    expect(last.task.findings).toEqual([]);
    const assessments = last.task.resolved_findings?.[0]?.resolution.assessments;
    expect(assessments?.map(({ agent, verdict }) => [agent, verdict])).toEqual([[AGENTS[0], "resolved_by_remediation"], [AGENTS[1], "not_assessed"]]);
    expect(reload(last.task).resolved_findings).toEqual(last.task.resolved_findings);
  });

  it("reloads the resolution of a pre-upgrade (legacy) prior Finding a current run retired over a not_assessed vote", () => {
    // The ledger follows the run that wrote it, not the Finding it retires: a
    // current run completes its ledger whatever protocol the prior Finding was raised under.
    const legacyFinding = prior("code-reviewer-1", AGENTS[0], "advisory", "pre-upgrade assertion");
    const current = currentLifecycleTask(3, AGENTS[0]);
    const task: Task = { ...current, findings: [legacyFinding], critical_findings: [], advisory_findings: [legacyFinding.claim],
      review_run: { ...current.review_run!, prior_finding_ids: [legacyFinding.id] } };
    const staged = recordReviewRunEvidence(task, PACKET, 3, notAssessedEvidence(task, AGENTS[1]));
    if (!staged.ok) throw new Error(staged.error);
    const last = recordReviewRunEvidence(staged.task, PACKET, 3, currentEvidence(staged.task, AGENTS[0], "resolved_by_remediation", 0));
    if (!last.ok) throw new Error(last.error);
    expect(last.task.resolved_findings?.map(({ finding, resolution }) =>
      [finding.id, resolution.ledger, resolution.assessments.map(({ verdict }) => verdict)]))
      .toEqual([[legacyFinding.id, "engine-completed", ["resolved_by_remediation", "not_assessed"]]]);
    expect(reload(last.task).resolved_findings).toEqual(last.task.resolved_findings);
  });

  it("refuses at load a not_assessed vote in a resolution that does not say a current run's ledger wrote it", () => {
    const task = currentLifecycleTask(3, AGENTS[0]);
    const staged = recordReviewRunEvidence(task, PACKET, 3, notAssessedEvidence(task, AGENTS[1]));
    if (!staged.ok) throw new Error(staged.error);
    const last = recordReviewRunEvidence(staged.task, PACKET, 3, currentEvidence(staged.task, AGENTS[0], "resolved_by_remediation", 0));
    if (!last.ok) throw new Error(last.error);
    const raw = JSON.parse(JSON.stringify(graph(last.task)));
    expect(parseTaskGraph(structuredClone(raw)).ok).toBe(true);
    delete raw.tasks[0].resolved_findings[0].resolution.ledger;
    expect(parseTaskGraph(structuredClone(raw)).ok).toBe(false);
    raw.tasks[0].resolved_findings[0].resolution.ledger = "judged";
    expect(parseTaskGraph(raw).ok).toBe(false);
  });

  it("leaves a historical run's resolution unstamped: its ledger holds judged votes only", () => {
    let task = start();
    for (const agent of AGENTS) task = applyAgent(task, agent, ["resolved_by_remediation", "resolved_by_remediation"]);
    expect(task.resolved_findings).toHaveLength(2);
    for (const { resolution } of task.resolved_findings ?? []) expect(resolution.ledger).toBeUndefined();
    expect(reload(task).resolved_findings).toEqual(task.resolved_findings);
  });

  it("keeps a Finding active when its owner left it unassessed, however the rest voted", () => {
    const task = currentLifecycleTask(3, AGENTS[0]);
    const staged = recordReviewRunEvidence(task, PACKET, 3, notAssessedEvidence(task, AGENTS[0]));
    if (!staged.ok) throw new Error(staged.error);
    const last = recordReviewRunEvidence(staged.task, PACKET, 3, currentEvidence(staged.task, AGENTS[1], "resolved_by_remediation", 0));
    if (!last.ok) throw new Error(last.error);
    expect(last.task.findings?.map(({ id }) => id)).toEqual(task.findings?.map(({ id }) => id));
    expect(last.task.resolved_findings).toEqual([]);
    expect(last.task.review_status).toBe("blocked");
  });

  it("refuses at load a stored not_assessed record without the engine's own sentence, or in a historical run", () => {
    const task = currentLifecycleTask(3, AGENTS[0]);
    const staged = recordReviewRunEvidence(task, PACKET, 3, notAssessedEvidence(task, AGENTS[1]));
    if (!staged.ok) throw new Error(staged.error);
    const raw = JSON.parse(JSON.stringify(graph(staged.task)));
    raw.tasks[0].review_run.evidence[0].prior_assessments[0].reason = "skipped";
    expect(parseTaskGraph(raw).ok).toBe(false);

    const historical = start();
    const legacy = recordReviewRunEvidence(historical, PACKET, 1, {
      agent: AGENTS[0], new_findings: [],
      prior_assessments: (historical.review_run?.prior_finding_ids ?? []).map((finding_id) => ({ finding_id, verdict: "still_present", reason: "checked" })),
    });
    if (!legacy.ok) throw new Error(legacy.error);
    const rawLegacy = JSON.parse(JSON.stringify(graph(legacy.task)));
    expect(parseTaskGraph(structuredClone(rawLegacy)).ok).toBe(true);
    rawLegacy.tasks[0].review_run.evidence[0].prior_assessments[0] = storedNotAssessed(rawLegacy.tasks[0].review_run.prior_finding_ids[0]);
    expect(parseTaskGraph(rawLegacy).ok).toBe(false);
  });
});

/** The current lifecycle Task issued under v6, its evidence cited (ADR-0182). */
function citedLifecycleTask(): Task {
  const task = currentLifecycleTask(3, AGENTS[0]);
  const issued = task.review_run;
  if (issued?.reviewer_protocol === undefined) throw new Error("current fixture required");
  const run: CitedReviewRun = { ...issued, reviewer_protocol: REVIEWER_PROTOCOL_V6, evidence: [] };
  return { ...task, review_run: run };
}

const PLACE = { kind: "line", file: "src/x.ts", line: 4 } as const;
function citedEvidence(task: Task, agent: string, verdict: "still_present" | "resolved_by_remediation"): CitedReviewRunEvidence {
  const { protocolVersion: _uncited, prior_assessments, new_findings: _none, ...slot } = currentEvidence(task, agent, verdict, 0);
  const [cited] = REVIEWER_WIRE_CONTRACT_EXAMPLE_V6.findings;
  return { protocolVersion: 6, ...slot,
    prior_assessments: prior_assessments.map(({ finding_id }) => verdict === "still_present"
      ? { finding_id, verdict, reason: "Still there.", counterEvidence: [PLACE] }
      : { finding_id, verdict, reason: "Fixed.", fixedAt: [PLACE] }),
    new_findings: [{ protocolVersion: 6, ...reviewerDraftV6Schema.parse({ ...cited, file: "src/x.ts", claim: `${agent} found it` }) }] };
}

describe("a v6 run's cited ledger through staging, finalization and reload (ADR-0182)", () => {
  const settle = (last: "still_present" | "resolved_by_remediation"): Task => {
    const task = citedLifecycleTask();
    const staged = recordReviewRunEvidence(task, PACKET, 3, citedEvidence(task, AGENTS[0], "resolved_by_remediation"));
    if (!staged.ok) throw new Error(staged.error);
    const done = recordReviewRunEvidence(reload(staged.task), PACKET, 3, citedEvidence(task, AGENTS[1], last));
    if (!done.ok) throw new Error(done.error);
    return done.task;
  };

  it("retires a Finding with every vote's citation kept, and reloads it with the run's own cited Findings", () => {
    const settled = settle("resolved_by_remediation");
    expect(settled.resolved_findings?.map(({ resolution }) => [resolution.ledger, resolution.assessments])).toEqual([["cited", AGENTS.map((agent) =>
      ({ finding_id: "code-reviewer-1", verdict: "resolved_by_remediation", reason: "Fixed.", fixedAt: [PLACE], agent }))]]);
    expect(settled.findings?.map(({ protocolVersion, claim }) => [protocolVersion, claim]))
      .toEqual(AGENTS.map((agent) => [6, `${agent} found it`]));
    const reloaded = reload(settled);
    expect(reloaded.resolved_findings).toEqual(settled.resolved_findings);
    expect(reloaded.findings).toEqual(settled.findings);
  });

  it("keeps the Finding when another reviewer's dissent is cited, although its reason names no line", () => {
    const settled = settle("still_present");
    expect(settled.resolved_findings).toEqual([]);
    expect(settled.findings?.[0]?.id).toBe("code-reviewer-1");
  });

  it("refuses evidence of the other version, in either direction, without a change", () => {
    const cited = citedLifecycleTask();
    expect(recordReviewRunEvidence(cited, PACKET, 3, currentEvidence(cited, AGENTS[0], "still_present", 0)).ok).toBe(false);
    const uncited = currentLifecycleTask(3, AGENTS[0]);
    expect(recordReviewRunEvidence(uncited, PACKET, 3, citedEvidence(uncited, AGENTS[0], "still_present")).ok).toBe(false);
  });

  it("stages no v6 evidence that holds one uncited verdict or one uncited finding, and drops neither", () => {
    const task = citedLifecycleTask();
    const cited = citedEvidence(task, AGENTS[0], "still_present");
    const uncited = currentEvidence(task, AGENTS[0], "still_present", 1);
    expect(recordReviewRunEvidence(task, PACKET, 3, cited).ok).toBe(true);
    for (const mixed of [
      { ...cited, prior_assessments: uncited.prior_assessments },
      { ...cited, new_findings: [...cited.new_findings, ...uncited.new_findings] },
    ]) {
      expect(recordReviewRunEvidence(task, PACKET, 3, mixed as unknown as CitedReviewRunEvidence))
        .toEqual({ ok: false, error: "current review requires current evidence" });
    }
  });

  type StoredRun = { reviewer_protocol: unknown; evidence: [{ protocolVersion: number;
    prior_assessments: [Record<string, unknown>]; new_findings: [Record<string, unknown>] }] };
  it.each<[string, (run: StoredRun) => void]>([
    ["a verdict that lost its citations", (run) => { delete run.evidence[0].prior_assessments[0].fixedAt; }],
    ["an empty citation list", (run) => { run.evidence[0].prior_assessments[0].fixedAt = []; }],
    ["a not_assessed vote", (run) => { run.evidence[0].prior_assessments[0] = { ...storedNotAssessed("code-reviewer-1") }; }],
    ["a finding stored as uncited", (run) => { run.evidence[0].new_findings[0].protocolVersion = 2; }],
    ["evidence stored as uncited", (run) => { run.evidence[0].protocolVersion = 2; }],
    ["a field no evidence has", (run) => { Object.assign(run.evidence[0], { note: "x" }); }],
    ["more findings than one payload may hold", (run) => {
      const [found] = run.evidence[0].new_findings;
      Object.assign(run.evidence[0], { new_findings: Array.from({ length: REVIEWER_PAYLOAD_LIMITS.findings + 1 }, () => found) });
    }],
    ["a run said to be a v5 one", (run) => { run.reviewer_protocol = WAVE_REVIEWER_PROTOCOL_V5; }],
  ])("refuses at load a staged v6 run with %s", (_name, corrupt) => {
    const task = citedLifecycleTask();
    const staged = recordReviewRunEvidence(task, PACKET, 3, citedEvidence(task, AGENTS[0], "resolved_by_remediation"));
    if (!staged.ok) throw new Error(staged.error);
    const raw = JSON.parse(JSON.stringify(graph(staged.task)));
    expect(parseTaskGraph(structuredClone(raw)).ok).toBe(true);
    corrupt(raw.tasks[0].review_run);
    expect(parseTaskGraph(raw).ok).toBe(false);
  });

  type StoredResolution = { ledger: string; assessments: [Record<string, unknown>, Record<string, unknown>] };
  it.each<[string, (resolution: StoredResolution) => void]>([
    ["whose first vote lost its citation", ({ assessments }) => { delete assessments[0].fixedAt; }],
    ["whose last vote lost its citation", ({ assessments }) => { delete assessments[1].fixedAt; }],
    ["with a not_assessed vote", ({ assessments }) => { assessments[1] = { ...storedNotAssessed("code-reviewer-1"), agent: AGENTS[1] }; }],
    ["whose stamp says it never had a citation", (resolution) => { resolution.ledger = "engine-completed"; }],
  ])("refuses at load a cited resolution %s", (_name, corrupt) => {
    const raw = JSON.parse(JSON.stringify(graph(settle("resolved_by_remediation"))));
    expect(parseTaskGraph(structuredClone(raw)).ok).toBe(true);
    corrupt(raw.tasks[0].resolved_findings[0].resolution);
    expect(parseTaskGraph(raw).ok).toBe(false);
  });
});

describe("what a stored Review Run must be before anything reads it", () => {
  const errorOf = (task: Task, run: object): string | null =>
    reviewRunError(JSON.parse(JSON.stringify(run)), task.review_generation, task.findings, "review_run");

  it("refuses a current run that lacks a supported descriptor, its Wave Gate run, its workspace or its slots", () => {
    const task = currentLifecycleTask(3);
    const run = task.review_run!;
    expect(errorOf(task, run)).toBeNull();
    for (const lacking of [
      { reviewer_protocol: { ...REVIEWER_PROTOCOL_V6, version: 7 } }, { wave_gate_run_id: "not a run id" },
      { workspace_scope: undefined }, { slot_authority: undefined },
    ]) {
      expect(errorOf(task, { ...run, ...lacking }), Object.keys(lacking)[0])
        .toBe("review_run current review requires supported descriptor, workspace and slots");
    }
  });

  it("refuses a current draft whose file the run's workspace does not hold", () => {
    const task = citedLifecycleTask();
    const evidence = citedEvidence(task, AGENTS[0], "still_present");
    const naming = (file: string) => errorOf(task, { ...task.review_run!, evidence: [{ ...evidence, new_findings: evidence.new_findings.map((draft) => ({ ...draft, file })) }] });
    expect(naming("src/x.ts")).toBeNull();
    expect(naming("src/elsewhere.ts")).toBe("review_run.evidence[0].new_findings must be well-formed draft findings");
  });

  it("refuses in a historical run what only a current one could have written, and a draft that is none", () => {
    const task = start();
    const run = task.review_run!;
    const evidence = { agent: AGENTS[0], new_findings: [{ severity: "advisory", claim: "vague", file: null, line: null }],
      prior_assessments: run.prior_finding_ids.map((finding_id) => ({ finding_id, verdict: "still_present", reason: "checked" })) };
    const holding = (changed: object) => errorOf(task, { ...run, evidence: [{ ...evidence, ...changed }] });
    expect(holding({})).toBeNull();
    for (const field of [{ protocolVersion: 2 }, { request_id: "request:first:1" }, { context_digest: "c".repeat(64) }]) {
      expect(holding(field), Object.keys(field)[0]).toBe("review_run.evidence[0] protocol must match Review Run authority");
    }
    const [currentDraft] = currentEvidence(currentLifecycleTask(1), AGENTS[0], "still_present", 1).new_findings;
    for (const draft of [currentDraft, { severity: "advisory" }, null]) {
      expect(holding({ new_findings: [draft] })).toBe("review_run.evidence[0].new_findings must be well-formed draft findings");
    }
  });
});

describe("a v5 run recorded before v6 existed", () => {
  const fields = z.record(z.string(), z.unknown());
  const recorded = z.object({
    issued: z.looseObject({ review_run: fields }),
    evidence: z.tuple([z.unknown(), z.unknown()]),
    // Named, so a recording that lost one of them cannot pass by having less to compare.
    settled: z.looseObject({ findings: z.array(fields).min(1), resolved_findings: z.array(fields).min(1), accepted_review_authority: fields, review_status: z.string() }),
  }).parse(JSON.parse(readFileSync(new URL("../fixtures/reviewer-protocol-v5/settlement.json", import.meta.url), "utf8")));
  /** The recorded Task holding `evidence`, loaded as a stored State File. */
  const loaded = (state: object, evidence?: readonly unknown[]): Task => {
    const raw = JSON.parse(JSON.stringify(graph(reviewedTask())));
    const { review_run, ...task } = { ...recorded.issued, ...state };
    raw.tasks = [{ ...raw.tasks[0], ...task, ...(evidence === undefined ? {} : { review_run: { ...review_run, evidence } }) }];
    const parsed = parseTaskGraph(raw);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed));
    return parsed.value.tasks[0]!;
  };

  it("loads, and settles to the exact Task the older engine wrote: prose decides its dissents", () => {
    const [first, second] = recorded.evidence;
    // The second reviewer's recorded evidence, typed by the stored-evidence parse alone.
    const last = loaded({}, [second]).review_run!.evidence[0]!;
    const settled = recordReviewRunEvidence(loaded({}, [first]), PACKET, 3, last);
    if (!settled.ok) throw new Error(settled.error);
    expect(settled.completed).toBe(true);
    const written = JSON.parse(JSON.stringify(settled.task));
    for (const [field, value] of Object.entries(recorded.settled)) expect(written[field], field).toEqual(value);
    expect(written).not.toHaveProperty("review_run");
  });

  it("reloads the settled Task the older engine wrote, unchanged", () => {
    const task = JSON.parse(JSON.stringify(loaded(recorded.settled)));
    for (const [field, value] of Object.entries(recorded.settled)) expect(task[field], field).toEqual(value);
  });
});

describe("current stored review lifecycle properties", () => {
  it("does not claim a failure-state mutation when an unrelated reviewer failure is ignored", () => {
    const task = currentLifecycleTask(1);
    const resolution = { kind: "evidence-failed", agent: "foreign-reviewer", message: "invalid evidence" } as const;
    const applied = applyReviewResolution(task, resolution);
    expect(applied).toBe(task);
    expect(reviewResolutionLog(task.id, resolution, applied, false)).toContain("review evidence rejected");
    expect(reviewResolutionLog(task.id, resolution, applied, false)).not.toContain("marking evidence_capture_failed");
  });
  it("waits for the whole roster, conserves exact audits, and retains descriptor after completion", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 10000 }), fc.integer({ min: 1, max: 8 }), (generation, count) => {
      const task = currentLifecycleTask(generation);
      const first = recordReviewRunEvidence(task, PACKET, generation, currentEvidence(task, AGENTS[0], "resolved_by_remediation", count));
      if (!first.ok) throw new Error(first.error);
      expect(first.completed).toBe(false);
      expect(first.task.findings).toEqual(task.findings);
      const reloaded = parseTaskGraph(JSON.parse(JSON.stringify(graph(first.task))));
      if (!reloaded.ok) throw new Error(JSON.stringify(reloaded));
      const staged = reloaded.value.tasks[0]!;
      expect(staged.review_run).toEqual(first.task.review_run);
      const retained = preserveAcceptedReviewRunFindings(staged);
      expect(retained.findings).toHaveLength(count + 1);
      expect(retained.resolved_findings).toEqual([]);
      expect(retained.findings?.slice(1).every((finding) => finding.protocolVersion === 2 && finding.severity === "advisory" && finding.reason === " exact benefit ")).toBe(true);
      const last = recordReviewRunEvidence(staged, PACKET, generation, currentEvidence(staged, AGENTS[1], "resolved_by_remediation", count));
      if (!last.ok) throw new Error(last.error);
      expect(last.completed).toBe(true);
      expect(last.task.findings).toHaveLength(count * 2);
      expect(last.task.resolved_findings?.[0]?.finding).toEqual(task.findings?.[0]);
      expect(last.task.resolved_findings?.[0]?.resolution.assessments.map(({ reason }) => reason)).toEqual(["  exact\n assessment ", "  exact\n assessment "]);
      expect(last.task.accepted_review_authority?.reviewer_protocol).toEqual(REVIEWER_PROTOCOL_V2);
      const completed = parseTaskGraph(JSON.parse(JSON.stringify(graph(last.task))));
      if (!completed.ok) throw new Error(JSON.stringify(completed));
      expect(completed.value.tasks[0]?.resolved_findings).toEqual(last.task.resolved_findings);
      expect(recordReviewRunEvidence(last.task, PACKET, generation, currentEvidence(task, AGENTS[0], "resolved_by_remediation", count)).ok).toBe(false);
    }), { seed: 19471, numRuns: 60 });
  });
  it("refuses wrong request/context/attempt and contradictory exact re-emission without mutation", () => {
    const task = currentLifecycleTask(2);
    const evidence = currentEvidence(task, AGENTS[0], "still_present", 0);
    for (const changed of [{ ...evidence, request_id: "request:foreign" }, { ...evidence, context_digest: "a".repeat(64) }, { ...evidence, attempted: 2 as const }]) {
      expect(recordReviewRunEvidence(task, PACKET, 2, changed).ok).toBe(false);
    }
    const original = task.findings?.[0];
    if (original?.protocolVersion !== 2) throw new Error("current prior expected");
    const { id: _id, agent: _agent, review_generation: _generation, review_packet_id: _packet, ...draft } = original;
    expect(recordReviewRunEvidence(task, PACKET, 2, { ...currentEvidence(task, AGENTS[0], "resolved_by_remediation", 0), new_findings: [draft] }).ok).toBe(false);
    expect(task.review_run?.evidence).toEqual([]);
  });
});
import {
  applyFindingOutcomes,
  mergeFindings,
  recordReviewRunEvidence,
  startReviewRun,
  type Finding,
} from "../../src/core/findings";
import {
  applyReviewResolution,
  invalidateTaskReview,
  makeParsedFindings,
  resolveBoundReviewFindings,
  resolveTaskReviewFindings,
  reviewResolutionLog,
} from "../../src/core/review-output";
import { fixFull } from "../../src/handlers/helpers/validate-task-graph";
import { parseTaskGraph } from "../../src/state-manager";
import type { HeadSha, PacketId } from "../../src/core/review-packet";
import type { PriorFindingVerdict, ReviewRun, Task, TaskGraph } from "../../src/types";
import { findingId } from "../fixtures/finding-id";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";

// Branded as parsePacketId/parseHeadSha would mint them, so these fixtures
// bind exactly the way the production call site does.
const PACKET = "a".repeat(64) as PacketId;
const HEAD = "b".repeat(40) as HeadSha;
const AGENTS = ["code-reviewer", "silent-failure-hunter"] as const;

const prior = (id: string, agent: string, severity: "critical" | "advisory", claim: string): Finding => ({
  id: findingId(id),
  agent,
  severity,
  file: "src/x.ts",
  line: 1,
  claim,
});

function reviewedTask(): Task {
  const findings = [
    prior("code-reviewer-1", "code-reviewer", "critical", "null result is silently accepted"),
    prior("silent-failure-hunter-1", "silent-failure-hunter", "advisory", "error context is vague"),
  ];
  return {
    id: "T1",
    description: "fix review findings",
    agent: "code-implementer-agent",
    wave: 1,
    status: "implemented",
    proof: satisfiedProof([]),
    depends_on: [],
    review_status: "pending",
    review_generation: 1,
    findings,
    critical_findings: [findings[0]!.claim],
    advisory_findings: [findings[1]!.claim],
    refuted_findings: [],
    resolved_findings: [],
  };
}

function start(task = reviewedTask()): Task {
  const transition = startReviewRun(task, {
    generation: 1,
    packetId: PACKET,
    headSha: HEAD,
    expectedAgents: AGENTS,
  });
  expect(transition.ok).toBe(true);
  if (!transition.ok) throw new Error(transition.error);
  return transition.task;
}

function reviewLifecycle(
  run: ReviewRun,
  verdicts: readonly PriorFindingVerdict[],
  reasons: readonly (string | undefined)[] = [],
): Readonly<{ prior_findings: readonly Readonly<Record<string, unknown>>[] }> {
  return {
    prior_findings: run.prior_finding_ids.map((finding_id, index) => ({
      finding_id,
      verdict: verdicts[index],
      reason: reasons[index] ?? (verdicts[index] === "resolved_by_remediation"
        ? "Verified the remediation in the packet postimage"
        : "The packet still contains the failing behavior"),
    })),
  };
}

function transcript(
  run: ReviewRun,
  verdicts: readonly PriorFindingVerdict[],
  findings: readonly { severity: "critical" | "advisory"; claim: string }[] = [],
  reasons: readonly (string | undefined)[] = [],
): string {
  const critical = findings.filter((finding) => finding.severity === "critical");
  const advisory = findings.filter((finding) => finding.severity === "advisory");
  const markerLines = [
    ...critical.map((finding) => `CRITICAL: ${finding.claim}`),
    ...advisory.map((finding) => `ADVISORY: ${finding.claim}`),
  ];
  return [
    "### Machine Summary",
    `REVIEW_GENERATION: ${run.generation}`,
    `REVIEW_PACKET_ID: ${run.packet_id}`,
    `CRITICAL_COUNT: ${critical.length}`,
    `ADVISORY_COUNT: ${advisory.length}`,
    ...markerLines,
    "```findings",
    JSON.stringify(findings.map((finding) => ({ ...finding, file: "src/x.ts", line: 2 }))),
    "```",
    "```review_lifecycle",
    JSON.stringify(reviewLifecycle(run, verdicts, reasons)),
    "```",
  ].join("\n");
}

function applyAgent(
  task: Task,
  agent: string,
  verdicts: readonly PriorFindingVerdict[],
  findings: readonly { severity: "critical" | "advisory"; claim: string }[] = [],
  reasons: readonly (string | undefined)[] = [],
): Task {
  const run = task.review_run!;
  const resolution = resolveBoundReviewFindings(transcript(run, verdicts, findings, reasons), agent, run);
  expect(resolution.kind).toBe("bound-findings");
  return applyReviewResolution(task, resolution);
}

function graph(task: Task): TaskGraph {
  return {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    plan_title: "review lifecycle",
    plan_file: ".claude/plans/review.md",
    spec_file: ".claude/specs/review.md",
    current_wave: 1,
    executing_tasks: [],
    tasks: [task],
    wave_gates: {
      "1": { impl_complete: true, tests_passed: null, reviews_complete: false, blocked: false },
    },
  };
}

describe("packet-bound remediation review runs", () => {
  it("migrates a legacy task onto generation zero when its first packet starts", () => {
    const legacy = { ...reviewedTask(), review_generation: undefined };
    const transition = startReviewRun(legacy, {
      generation: 0,
      packetId: PACKET,
      headSha: HEAD,
      expectedAgents: AGENTS,
    });
    expect(transition.ok).toBe(true);
    if (!transition.ok) return;
    expect(transition.task.review_generation).toBe(0);
    expect(parseTaskGraph(graph(transition.task)).ok).toBe(true);
  });

  it("keeps a first review pending until the complete roster lands", () => {
    const empty: Task = {
      ...reviewedTask(),
      review_generation: 0,
      findings: [],
      critical_findings: [],
      advisory_findings: [],
    };
    const opened = startReviewRun(empty, {
      generation: 0,
      packetId: PACKET,
      headSha: HEAD,
      expectedAgents: AGENTS,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    let task = applyAgent(opened.task, AGENTS[0], [], [
      { severity: "critical", claim: "first reviewer blocker" },
    ]);
    expect(task.review_status).toBe("pending");
    expect(task.findings).toEqual([]);
    task = applyAgent(task, AGENTS[1], []);
    expect(task.review_status).toBe("blocked");
    expect(task.critical_findings).toEqual(["first reviewer blocker"]);
  });

  it("finalizes remediation assessments in roster order when reviewers finish in reverse order", () => {
    let task = start();
    task = applyAgent(task, AGENTS[1], ["resolved_by_remediation", "resolved_by_remediation"]);
    task = applyAgent(task, AGENTS[0], ["resolved_by_remediation", "resolved_by_remediation"]);

    expect(task.resolved_findings?.[0]?.resolution.assessments.map(({ agent }) => agent))
      .toEqual(AGENTS);
    expect(parseTaskGraph(graph(task))).toMatchObject({ ok: true });
  });

  it("recovers legacy view-only findings before freezing the packet snapshot", () => {
    const legacy: Task = {
      ...reviewedTask(),
      findings: undefined,
      critical_findings: ["legacy blocker"],
      advisory_findings: [],
      review_generation: 0,
    };
    const opened = startReviewRun(legacy, {
      generation: 0,
      packetId: PACKET,
      headSha: HEAD,
      expectedAgents: AGENTS,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.task.review_run?.prior_finding_ids).toEqual(["recovered-view-1"]);
    expect(opened.task.findings?.map(({ claim }) => claim)).toEqual(["legacy blocker"]);

    let task = applyAgent(opened.task, AGENTS[0], ["still_present"]);
    task = applyAgent(task, AGENTS[1], ["resolved_by_remediation"]);
    expect(task.critical_findings).toEqual(["legacy blocker"]);
    expect(task.review_status).toBe("blocked");
    expect(parseTaskGraph(graph(task))).toMatchObject({ ok: true });
  });

  it("does not retire anything until every expected reviewer explicitly resolves every prior finding", () => {
    let task = start();
    task = applyAgent(task, AGENTS[0], ["resolved_by_remediation", "resolved_by_remediation"], [
      { severity: "advisory", claim: "new advice from the first reviewer" },
    ]);

    expect(task.review_status).toBe("pending");
    expect(task.findings).toHaveLength(2);
    expect(task.resolved_findings).toEqual([]);
    expect(task.review_run?.evidence.map(({ agent }) => agent)).toEqual([AGENTS[0]]);

    task = applyAgent(task, AGENTS[1], ["resolved_by_remediation", "resolved_by_remediation"], [
      { severity: "critical", claim: "new blocker from the sibling reviewer" },
    ]);

    expect(task.review_run).toBeUndefined();
    expect(task.review_status).toBe("blocked");
    expect(task.findings?.map(({ claim }) => claim)).toEqual([
      "new advice from the first reviewer",
      "new blocker from the sibling reviewer",
    ]);
    expect(task.critical_findings).toEqual(["new blocker from the sibling reviewer"]);
    expect(task.advisory_findings).toEqual(["new advice from the first reviewer"]);
    expect(task.resolved_findings?.map(({ finding }) => finding.id)).toEqual([
      "code-reviewer-1",
      "silent-failure-hunter-1",
    ]);
    expect(task.resolved_findings?.[0]?.resolution.expected_agents).toEqual(AGENTS);
    expect(task.resolved_findings?.[0]?.resolution.assessments.map(({ agent }) => agent))
      .toEqual(AGENTS);
    expect(task.refuted_findings).toEqual([]);
    expect(parseTaskGraph(graph(task)).ok).toBe(true);
  });

  it("retires a prior finding on its owner's resolution when a dissent carries no concrete evidence", () => {
    // Production regression: out-of-scope reviewers answered "not re-verified"
    // for fixed findings, and unanimity carried them across generations.
    let task = start();
    task = applyAgent(task, AGENTS[0], ["resolved_by_remediation", "resolved_by_remediation"]);
    task = applyAgent(task, AGENTS[1], ["still_present", "resolved_by_remediation"], [], [
      "Outside my lens; not re-verified in src/x.ts",
    ]);

    expect(task.findings).toEqual([]);
    expect(task.resolved_findings?.map(({ finding }) => finding.id)).toEqual([
      "code-reviewer-1",
      "silent-failure-hunter-1",
    ]);
    expect(task.resolved_findings?.[0]?.resolution.assessments.map(({ verdict }) => verdict))
      .toEqual(["resolved_by_remediation", "still_present"]);
    expect(task.review_status).toBe("passed");
    expect(parseTaskGraph(graph(task)).ok).toBe(true);
  });

  it("keeps a prior finding active when its owner says it is still present", () => {
    let task = start();
    task = applyAgent(task, AGENTS[0], ["still_present", "resolved_by_remediation"]);
    task = applyAgent(task, AGENTS[1], ["resolved_by_remediation", "resolved_by_remediation"]);

    expect(task.findings?.map(({ id }) => id)).toEqual(["code-reviewer-1"]);
    expect(task.resolved_findings?.map(({ finding }) => finding.id)).toEqual([
      "silent-failure-hunter-1",
    ]);
    expect(task.review_status).toBe("blocked");
  });

  it("keeps a prior finding active when another reviewer cites file:line counter-evidence", () => {
    let task = start();
    task = applyAgent(task, AGENTS[0], ["resolved_by_remediation", "resolved_by_remediation"]);
    task = applyAgent(task, AGENTS[1], ["still_present", "resolved_by_remediation"], [], [
      "src/x.ts:12 still accepts the null result unchecked",
    ]);

    expect(task.findings?.map(({ id }) => id)).toEqual(["code-reviewer-1"]);
    expect(task.review_status).toBe("blocked");
    expect(parseTaskGraph(graph(task)).ok).toBe(true);
  });

  it("cannot retire packet-bound findings without a newer implementation generation", () => {
    const packetBound: Task = {
      ...reviewedTask(),
      findings: reviewedTask().findings?.map((finding) => ({
        ...finding,
        review_generation: 1,
        review_packet_id: "d".repeat(64),
      })),
    };
    let task = start(packetBound);
    task = applyAgent(task, AGENTS[0], ["resolved_by_remediation", "resolved_by_remediation"]);
    task = applyAgent(task, AGENTS[1], ["resolved_by_remediation", "resolved_by_remediation"]);

    expect(task.resolved_findings).toEqual([]);
    expect(task.findings?.map(({ id }) => id)).toEqual([
      "code-reviewer-1",
      "silent-failure-hunter-1",
    ]);
    expect(task.review_status).toBe("blocked");
  });

  it("requires exactly one lifecycle block even when a packet has no prior findings", () => {
    const empty = start({
      ...reviewedTask(),
      findings: [],
      critical_findings: [],
      advisory_findings: [],
    });
    const run = empty.review_run!;
    const withoutLifecycle = [
      "### Machine Summary",
      `REVIEW_GENERATION: ${run.generation}`,
      `REVIEW_PACKET_ID: ${run.packet_id}`,
      "CRITICAL_COUNT: 0",
      "ADVISORY_COUNT: 0",
    ].join("\n");
    expect(resolveBoundReviewFindings(withoutLifecycle, AGENTS[0], run))
      .toMatchObject({ kind: "evidence-failed", message: expect.stringContaining("block missing") });

    // `transcript()` always emits exactly ONE lifecycle block, so the split's
    // second half is never undefined and the ternary guarding it could not fire;
    // building the same string three times hid that.
    const single = transcript(run, []);
    const duplicated = `${single}\n\`\`\`review_lifecycle${single.split("```review_lifecycle")[1]!}`;
    expect(resolveBoundReviewFindings(duplicated, AGENTS[0], run))
      .toMatchObject({ kind: "evidence-failed", message: expect.stringContaining("exactly one") });
  });

  it("preserves the JSON parser cause for a malformed lifecycle block", () => {
    const task = start();
    const run = task.review_run!;
    const malformed = [
      "### Machine Summary",
      `REVIEW_GENERATION: ${run.generation}`,
      `REVIEW_PACKET_ID: ${run.packet_id}`,
      "CRITICAL_COUNT: 0",
      "ADVISORY_COUNT: 0",
      "```review_lifecycle",
      '{"prior_findings":[}',
      "```",
    ].join("\n");

    expect(resolveBoundReviewFindings(malformed, AGENTS[0], run)).toMatchObject({
      kind: "evidence-failed",
      message: expect.stringMatching(/^review_lifecycle block is not valid JSON: .+/),
    });
  });

  it("rejects surplus review_lifecycle root authority", () => {
    const run = start().review_run!;
    const valid = reviewLifecycle(run, ["still_present", "still_present"]);
    const drifted = transcript(run, ["still_present", "still_present"])
      .replace(JSON.stringify(valid), JSON.stringify({ ...valid, extra: "unauthorized" }));

    expect(resolveBoundReviewFindings(drifted, AGENTS[0], run)).toMatchObject({
      kind: "evidence-failed",
      message: "review_lifecycle contains unexpected field(s): extra",
    });
  });

  it("rejects surplus prior-assessment authority", () => {
    const run = start().review_run!;
    const original = transcript(run, ["still_present", "still_present"]);
    const valid = reviewLifecycle(run, ["still_present", "still_present"]);
    const priorFindings = valid.prior_findings.map((assessment, index) =>
      index === 0 ? { ...assessment, confidence: 1 } : assessment);
    const drifted = original.replace(JSON.stringify(valid), JSON.stringify({ prior_findings: priorFindings }));

    expect(resolveBoundReviewFindings(drifted, AGENTS[0], run)).toMatchObject({
      kind: "evidence-failed",
      message: "review_lifecycle.prior_findings[0] contains unexpected field(s): confidence",
    });
  });

  it("fails closed when a rerun omits the lifecycle block or a prior finding", () => {
    const task = start();
    const run = task.review_run!;
    const missingBlock = resolveBoundReviewFindings([
      "### Machine Summary",
      `REVIEW_GENERATION: ${run.generation}`,
      `REVIEW_PACKET_ID: ${run.packet_id}`,
      "CRITICAL_COUNT: 0",
      "ADVISORY_COUNT: 0",
    ].join("\n"), AGENTS[0], run);

    expect(missingBlock).toMatchObject({ kind: "evidence-failed" });
    expect(resolveBoundReviewFindings(
      "### Machine Summary\nCRITICAL_COUNT: 0\nADVISORY_COUNT: 0",
      AGENTS[0],
      run,
    )).toMatchObject({ kind: "evidence-failed" });
    const failed = applyReviewResolution(task, missingBlock);
    expect(failed.review_status).toBe("evidence_capture_failed");
    expect(failed.findings).toEqual(task.findings);
    expect(failed.resolved_findings).toEqual([]);
  });

  it("never falls back to legacy merge when implementation clears a run before its late result arrives", () => {
    const task = start();
    const run = task.review_run!;
    const lateTranscript = transcript(run, ["resolved_by_remediation", "resolved_by_remediation"], [
      { severity: "critical", claim: "stale new finding" },
    ]);
    const invalidated = invalidateTaskReview(task);
    const stale = resolveTaskReviewFindings(
      lateTranscript,
      AGENTS[0],
      invalidated.review_run,
      invalidated.review_generation,
    );

    expect(stale.kind).toBe("ignored-stale");
    expect(applyReviewResolution(invalidated, stale)).toEqual(invalidated);
    expect(invalidated.findings?.map(({ claim }) => claim)).not.toContain("stale new finding");
  });

  it("never treats markerless late output as a legacy review on a generation-aware task", () => {
    const invalidated = invalidateTaskReview(start());
    const markerless = [
      "### Machine Summary",
      "CRITICAL_COUNT: 1",
      "ADVISORY_COUNT: 0",
      "CRITICAL: stale markerless finding",
    ].join("\n");
    const stale = resolveTaskReviewFindings(
      markerless,
      AGENTS[0],
      invalidated.review_run,
      invalidated.review_generation,
    );

    expect(stale).toMatchObject({ kind: "ignored-stale" });
    expect(applyReviewResolution(invalidated, stale)).toEqual(invalidated);
  });

  it("surfaces a matching active-run evidence transition failure instead of logging staged", () => {
    const snapshot = start();
    const run = snapshot.review_run!;
    const resolution = resolveBoundReviewFindings(
      transcript(run, ["resolved_by_remediation", "resolved_by_remediation"]),
      AGENTS[0],
      run,
    );
    expect(resolution.kind).toBe("bound-findings");
    const changedCurrent: Task = {
      ...snapshot,
      review_run: { ...run, prior_finding_ids: [...run.prior_finding_ids].reverse() },
    };
    const applied = applyReviewResolution(changedCurrent, resolution);

    expect(applied.review_status).toBe("evidence_capture_failed");
    expect(applied.review_evidence_failures).toEqual([AGENTS[0]]);
    expect(applied.review_error).toContain("packet order");
    expect(reviewResolutionLog("T1", resolution, applied)).toContain("evidence_capture_failed");
    expect(reviewResolutionLog("T1", resolution, applied)).not.toContain("staged");
  });

  it("does not mint a duplicate when a reviewer re-emits an unchanged prior finding", () => {
    const base = reviewedTask();
    // A Task is fully readonly: produce a NEW task instead of assigning into
    // the loaded one — the invariant the type now enforces at compile time.
    const original: Task = {
      ...base,
      findings: base.findings?.map((finding, index) =>
        index === 0 ? { ...finding, line: 2 } : finding
      ),
    };
    let task = start(original);
    task = applyAgent(task, AGENTS[0], ["still_present", "still_present"], [
      { severity: "critical", claim: "null result is silently accepted" },
    ]);
    task = applyAgent(task, AGENTS[1], ["still_present", "still_present"]);

    expect(task.findings?.filter(({ claim }) => claim === "null result is silently accepted"))
      .toHaveLength(1);
  });

  it("fails evidence capture when one reviewer resolves and identically re-emits a prior finding", () => {
    const base = reviewedTask();
    // A Task is fully readonly: produce a NEW task instead of assigning into
    // the loaded one — the invariant the type now enforces at compile time.
    const original: Task = {
      ...base,
      findings: base.findings?.map((finding, index) =>
        index === 0 ? { ...finding, line: 2 } : finding
      ),
    };
    const task = applyAgent(
      start(original),
      AGENTS[0],
      ["resolved_by_remediation", "still_present"],
      [{ severity: "critical", claim: "null result is silently accepted" }],
    );

    expect(task.review_status).toBe("evidence_capture_failed");
    expect(task.review_evidence_failures).toEqual([AGENTS[0]]);
    expect(task.review_error).toContain("cannot mark prior finding code-reviewer-1 resolved_by_remediation");
    expect(task.findings?.filter(({ claim }) => claim === "null result is silently accepted"))
      .toHaveLength(1);
  });

  it("ignores evidence bound to an older packet or generation", () => {
    const task = start();
    const run = task.review_run!;
    const stale = resolveBoundReviewFindings(
      transcript({ ...run, packet_id: "c".repeat(64) }, ["resolved_by_remediation", "resolved_by_remediation"]),
      AGENTS[0],
      run,
    );

    expect(stale.kind).toBe("ignored-stale");
    expect(applyReviewResolution(task, stale)).toEqual(task);
  });

  it("blocks legacy merges and panel adjudication while the run owns the finding snapshot", () => {
    const task = start();
    expect(() => mergeFindings(task, makeParsedFindings({ criticalCount: 0 }), AGENTS[0]))
      .toThrow(/unbound merge cannot mutate active packet/);
    expect(() => applyFindingOutcomes(task, [{
      finding: { id: `T1:${task.findings![0]!.id}`, taskId: "T1" },
      survives: false,
      refutations: [{ lens: "intent", reason: "obsolete" }],
    }])).toThrow(/cannot adjudicate.*still collecting evidence/);
  });

  it("rejects duplicate or non-roster evidence without changing the task", () => {
    const task = start();
    const evidence = {
      agent: AGENTS[0],
      prior_assessments: task.review_run!.prior_finding_ids.map((finding_id) => ({
        finding_id,
        verdict: "resolved_by_remediation" as const,
        reason: "fixed",
      })),
      new_findings: [],
    };
    const first = recordReviewRunEvidence(task, PACKET, 1, evidence);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(recordReviewRunEvidence(first.task, PACKET, 1, evidence)).toMatchObject({ ok: false });
    expect(recordReviewRunEvidence(task, PACKET, 1, { ...evidence, agent: "foreign-reviewer" }))
      .toMatchObject({ ok: false });

    const resolution = resolveBoundReviewFindings(
      transcript(task.review_run!, ["resolved_by_remediation", "resolved_by_remediation"]),
      AGENTS[0],
      task.review_run!,
    );
    const duplicateApplication = applyReviewResolution(first.task, resolution);
    expect(duplicateApplication).toBe(first.task);
    expect(reviewResolutionLog("T1", resolution, duplicateApplication, false)).toContain("evidence ignored");
    expect(reviewResolutionLog("T1", resolution, duplicateApplication, false)).not.toContain("staged");
  });

  it("requires exact slot-attempt evidence for an engine-bound Review Run", () => {
    const task = start();
    const slots = [
      { agent: AGENTS[0], slot_id: "wave-slot:code-reviewer", attempted: 2 as const },
      { agent: AGENTS[1], slot_id: "wave-slot:silent-failure-hunter", attempted: 1 as const },
    ] as const;
    if (task.review_run === undefined || task.review_run.reviewer_protocol !== undefined) throw new Error("fixture requires legacy run");
    const bound: Task = {
      ...task,
      review_run: { ...task.review_run, slot_authority: slots },
    };
    const base = {
      agent: AGENTS[0],
      prior_assessments: bound.review_run!.prior_finding_ids.map((finding_id) => ({
        finding_id,
        verdict: "still_present" as const,
        reason: "still present",
      })),
      new_findings: [],
    };

    expect(recordReviewRunEvidence(bound, PACKET, 1, base)).toMatchObject({
      ok: false,
      error: expect.stringContaining("exact slot"),
    });
    expect(recordReviewRunEvidence(bound, PACKET, 1, {
      ...base,
      slot_id: slots[0].slot_id,
      attempted: 1,
    })).toMatchObject({ ok: false });
    const accepted = recordReviewRunEvidence(bound, PACKET, 1, {
      ...base,
      slot_id: slots[0].slot_id,
      attempted: slots[0].attempted,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(parseTaskGraph(graph(accepted.task)).ok).toBe(true);
  });

  it("opens a new generation on implementation writes without deleting audit or active findings", () => {
    const task = start();
    const invalidated = invalidateTaskReview(task);

    expect(invalidated.review_generation).toBe(2);
    expect(invalidated.review_run).toBeUndefined();
    expect(invalidated.review_status).toBe("pending");
    expect(invalidated.findings).toEqual(task.findings);
    expect(invalidated.resolved_findings).toEqual(task.resolved_findings);
  });

  it("proves in-progress runs and remediation audit records at the state boundary", () => {
    const inProgress = start();
    expect(parseTaskGraph(graph(inProgress)).ok).toBe(true);
    const repaired = JSON.parse(fixFull(graph(inProgress) as unknown as Record<string, unknown>).json);
    expect(repaired.tasks[0].review_run).toEqual(inProgress.review_run);
    expect(parseTaskGraph(repaired).ok).toBe(true);

    // The priors are the active Findings in order, less only advisories a
    // standing disposition suppressed (ADR-0090): a critical is always issued.
    const withPriors = (ids: readonly string[]) => {
      const snapshot = structuredClone(graph(inProgress)) as unknown as Record<string, unknown>;
      const snapshotTask = (snapshot.tasks as Array<Record<string, unknown>>)[0]!;
      (snapshotTask.review_run as Record<string, unknown>).prior_finding_ids = ids;
      return parseTaskGraph(snapshot);
    };
    expect(withPriors(["code-reviewer-1"]).ok).toBe(true);
    const missingCritical = withPriors(["silent-failure-hunter-1"]);
    expect(missingCritical.ok).toBe(false);
    if (!missingCritical.ok) expect(missingCritical.error).toContain("must issue every active critical finding");
    const reordered = withPriors(["silent-failure-hunter-1", "code-reviewer-1"]);
    expect(reordered.ok).toBe(false);
    if (!reordered.ok) expect(reordered.error).toContain("prior_finding_ids");
    expect(withPriors(["code-reviewer-1", "code-reviewer-9"]).ok).toBe(false);

    let completed = start();
    completed = applyAgent(completed, AGENTS[0], ["resolved_by_remediation", "resolved_by_remediation"]);
    completed = applyAgent(completed, AGENTS[1], ["resolved_by_remediation", "resolved_by_remediation"]);
    const collision = structuredClone(graph(completed)) as unknown as Record<string, unknown>;
    const collisionTask = (collision.tasks as Array<Record<string, unknown>>)[0]!;
    collisionTask.findings = [(collisionTask.resolved_findings as Array<Record<string, unknown>>)[0]!.finding];
    collisionTask.critical_findings = ["null result is silently accepted"];
    collisionTask.advisory_findings = [];
    const rejectedCollision = parseTaskGraph(collision);
    expect(rejectedCollision.ok).toBe(false);
    if (!rejectedCollision.ok) expect(rejectedCollision.error).toContain("resolved_findings");

    const impossibleGeneration = structuredClone(graph(completed)) as unknown as Record<string, unknown>;
    const impossibleTask = (impossibleGeneration.tasks as Array<Record<string, unknown>>)[0]!;
    const impossibleResolution = (impossibleTask.resolved_findings as Array<Record<string, unknown>>)[0]!;
    const storedFinding = impossibleResolution.finding as Record<string, unknown>;
    const storedResolution = impossibleResolution.resolution as Record<string, unknown>;
    storedFinding.review_generation = storedResolution.generation;
    storedFinding.review_packet_id = "e".repeat(64);
    const rejectedGeneration = parseTaskGraph(impossibleGeneration);
    expect(rejectedGeneration.ok).toBe(false);
    if (!rejectedGeneration.ok) expect(rejectedGeneration.error).toContain("resolved_findings");
  });

  it("repairs malformed remediation audit without deleting its valid nested finding", () => {
    let completed = start();
    completed = applyAgent(completed, AGENTS[0], ["resolved_by_remediation", "resolved_by_remediation"]);
    completed = applyAgent(completed, AGENTS[1], ["resolved_by_remediation", "resolved_by_remediation"]);
    const broken = structuredClone(graph(completed)) as unknown as Record<string, unknown>;
    const brokenTask = (broken.tasks as Array<Record<string, unknown>>)[0]!;
    const firstResolution = (brokenTask.resolved_findings as Array<Record<string, unknown>>)[0]!;
    const resolution = firstResolution.resolution as Record<string, unknown>;
    ((resolution.assessments as Array<Record<string, unknown>>)[0]!).reason = "";

    expect(parseTaskGraph(broken).ok).toBe(false);
    const repaired = fixFull(broken);
    const repairedGraph = JSON.parse(repaired.json);
    expect(repaired.notes).toContain(
      "T1: recovered finding from malformed remediation resolution — \"null result is silently accepted\"",
    );
    expect(repairedGraph.tasks[0].critical_findings).toEqual(["null result is silently accepted"]);
    expect(parseTaskGraph(repairedGraph)).toMatchObject({ ok: true });
    expect(fixFull(repairedGraph).json).toBe(JSON.stringify(repairedGraph, null, 2));
  });
});
