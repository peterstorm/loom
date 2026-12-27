/**
 * The plan sealed beside a Subject Digest (ADR-0091, loom#237): absent means
 * not sealed, null path and digest mean the Wave has no plan, and a path with a
 * digest means sealed to exactly that file and those bytes. A record written
 * before the field keeps loading, and is never read as "the plan is unchanged".
 */
import { describe, expect, it } from "vitest";
import { reviewRunError } from "../../src/core/findings";
import {
  acceptedReviewSeal,
  acceptedSubjectDigest,
  describePlanChange,
  parseReviewSeal,
  parseSubjectDigest,
  planChangeRemedy,
  planChangeSince,
  planSealOf,
  reviewSealOf,
  subjectDigestOf,
} from "../../src/core/review-subject";
import { WAVE_REVIEWER_PROTOCOL_V4 } from "../../src/core/reviewer-contract";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { WaveSpecCheckDocumentAuthority } from "../../src/types";
import { findingFixture } from "../fixtures/finding";
import { value } from "../fixtures/parse-result";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { NO_WAVE_PLAN, wavePlan } from "../fixtures/wave-plan";

const HEX = "f".repeat(64);
const PLAN = wavePlan("/plan.md");
const SUBJECT = subjectDigestOf({ task: "T1" });
const parse = (raw: Readonly<Record<string, unknown>>, current = true) => parseReviewSeal(raw, current, parseSubjectDigest);

describe("a stored review seal is read back as what it says of the plan", () => {
  it("tells not sealed, no plan and a plan apart", () => {
    expect(planSealOf(value(parse({})))).toEqual({ kind: "not-sealed" });
    expect(planSealOf(value(parse({ subject_digest: HEX })))).toEqual({ kind: "not-sealed" });
    expect(planSealOf(value(parse({ subject_digest: HEX, sealed_plan: NO_WAVE_PLAN })))).toEqual({ kind: "sealed", plan: NO_WAVE_PLAN });
    expect(planSealOf(value(parse({ subject_digest: HEX, sealed_plan: PLAN })))).toEqual({ kind: "sealed", plan: PLAN });
  });

  it("keeps exactly the fields the record stored", () => {
    expect(value(parse({ generation: 0 }))).toEqual({});
    expect(value(parse({ subject_digest: HEX, generation: 0 }))).toEqual({ subject_digest: HEX });
    expect(value(parse({ subject_digest: HEX, sealed_plan: NO_WAVE_PLAN }))).toEqual({ subject_digest: HEX, sealed_plan: NO_WAVE_PLAN });
  });

  it.each([
    ["a subject digest that is none", { subject_digest: "nope" }, "subject_digest"],
    ["a sealed plan that is none", { subject_digest: HEX, sealed_plan: null }, "sealed_plan"],
    ["a sealed plan whose digest is none", { subject_digest: HEX, sealed_plan: { ...PLAN, contentDigest: "nope" } }, "sealed_plan"],
    ["a sealed plan with a path and no digest", { subject_digest: HEX, sealed_plan: { ...PLAN, contentDigest: null } }, "sealed_plan"],
    ["a sealed plan with no subject digest", { sealed_plan: PLAN }, "subject_digest"],
  ])("refuses %s, naming the field", (_case, raw, field) => {
    const parsed = parse(raw);
    expect(parsed.ok ? "admitted" : parsed.error).toMatch(new RegExp(`^${field} must be`));
  });

  it("refuses any seal on a legacy record", () => {
    expect(parse({}, false)).toEqual({ ok: true, value: {} });
    expect(parse({ subject_digest: HEX }, false).ok).toBe(false);
    expect(parse({ sealed_plan: NO_WAVE_PLAN }, false).ok).toBe(false);
  });
});

describe("whether evidence rests on the plan as it stands has one answer", () => {
  const sealedTo = (plan: WaveSpecCheckDocumentAuthority) => reviewSealOf({ subject: SUBJECT, plan });

  it("is unchanged only for the same path holding the same bytes, or for no plan both times", () => {
    expect(planChangeSince(sealedTo(PLAN), wavePlan("/plan.md"))).toBeNull();
    expect(planChangeSince(sealedTo(NO_WAVE_PLAN), { path: null, contentDigest: null })).toBeNull();
  });

  const RESTORE = "this run is blocked: restore the plan as it was, or abandon the run and start again";
  it.each<[string, WaveSpecCheckDocumentAuthority, WaveSpecCheckDocumentAuthority, string]>([
    ["edited", PLAN, wavePlan("/plan.md", "edited"), "the plan /plan.md was edited since its review"],
    ["first named since", NO_WAVE_PLAN, PLAN, "the TaskGraph now names the plan /plan.md, and named none at its review"],
    ["no longer named", PLAN, NO_WAVE_PLAN, "the TaskGraph no longer names the plan /plan.md its review read"],
    ["another path with the same bytes", PLAN, wavePlan("/other.md"), "the TaskGraph now names the plan /other.md, and its review read /plan.md"],
  ])("a plan %s is a change that keeps both sides, and its sentence says which", (_case, sealed, plan, sentence) => {
    const change = planChangeSince(sealedTo(sealed), plan);
    expect(change).toEqual({ kind: "changed", sealed, plan });
    expect(describePlanChange(change!)).toBe(sentence);
    expect(planChangeRemedy(change!)).toBe(RESTORE);
  });

  it("a record that was never sealed is a change under any plan, and restoring the plan is no way out of it", () => {
    for (const plan of [PLAN, NO_WAVE_PLAN]) expect(planChangeSince({ subject_digest: SUBJECT }, plan)).toEqual({ kind: "not-sealed" });
    expect(describePlanChange({ kind: "not-sealed" })).toMatch(/nothing shows which plan it read$/);
    expect(planChangeRemedy({ kind: "not-sealed" })).toBe("this run is blocked: abandon the run and start again");
  });
});

describe("an acceptance seals the plan its Review Run recorded", () => {
  const task = { findings: [findingFixture("code-reviewer-1", "advisory", "src/t1.ts")] };
  const sealed = acceptedSubjectDigest(SUBJECT, task);

  it("copies the plan beside the sealed Subject Digest, and invents none", () => {
    expect(acceptedReviewSeal(reviewSealOf({ subject: SUBJECT, plan: PLAN }), task)).toEqual({ subject_digest: sealed, sealed_plan: PLAN });
    expect(acceptedReviewSeal(reviewSealOf({ subject: SUBJECT, plan: NO_WAVE_PLAN }), task)).toEqual({ subject_digest: sealed, sealed_plan: NO_WAVE_PLAN });
    expect(acceptedReviewSeal({ subject_digest: SUBJECT }, task)).toEqual({ subject_digest: sealed });
    expect(acceptedReviewSeal({}, task)).toEqual({});
  });

  it("leaves the Subject Digest what it was before the plan was sealed: the plan is compared on its own", () => {
    expect(acceptedReviewSeal({ subject_digest: SUBJECT, sealed_plan: PLAN }, task).subject_digest)
      .toBe(acceptedReviewSeal({ subject_digest: SUBJECT }, task).subject_digest);
  });
});

describe("the State File keeps what a run on an earlier engine stored", () => {
  const acceptance = {
    generation: 0, packet_id: "1".repeat(64), head_sha: "e".repeat(64), scope: ["src/t1.ts"],
    run_id: "run.in-flight", authority_digest: "a".repeat(64), reviewer_protocol: WAVE_REVIEWER_PROTOCOL_V4, subject_digest: HEX,
  };
  const load = (field: "accepted_review_authority" | "review_basis", authority: unknown) => {
    const graph = graphFixture([taskFixture({ id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [], status: "implemented", review_generation: 0, review_status: "passed" })]);
    const stored = { ...graph, tasks: graph.tasks.map((task) => ({ ...task, [field]: authority })) };
    return parseTaskGraph(JSON.parse(JSON.stringify(stored)));
  };
  const loaded = (authority: unknown) => value(load("accepted_review_authority", authority)).tasks[0]?.accepted_review_authority;

  it("loads an acceptance written without the field byte-identically, as not sealed", () => {
    const authority = loaded(acceptance);
    expect(JSON.stringify(authority)).toBe(JSON.stringify(acceptance));
    if (authority?.reviewer_protocol === undefined) throw new Error("the acceptance must load as a current one");
    expect(planSealOf(authority)).toEqual({ kind: "not-sealed" });
  });

  it.each([["no plan", NO_WAVE_PLAN], ["a plan", PLAN]])("round-trips an acceptance and a Review Basis sealed to %s", (_case, sealed_plan) => {
    const sealed = { ...acceptance, sealed_plan };
    expect(loaded(sealed)).toEqual(sealed);
    expect(value(load("review_basis", sealed)).tasks[0]?.review_basis).toEqual(sealed);
  });

  it("refuses a malformed sealed plan, naming the field", () => {
    const refused = load("accepted_review_authority", { ...acceptance, sealed_plan: { path: "/plan.md" } });
    expect(refused.ok ? "admitted" : refused.error).toContain("accepted_review_authority.sealed_plan must be");
  });

  const run = { generation: 0, packet_id: "1".repeat(64), head_sha: "c".repeat(40), expected_agents: ["code-reviewer"], prior_finding_ids: [],
    reviewer_protocol: WAVE_REVIEWER_PROTOCOL_V4, evidence: [],
    slot_authority: [{ agent: "code-reviewer", slot_id: `wave-slot:${"1".repeat(32)}`, attempted: 1,
      request_id: `wave-request:${"1".repeat(32)}:1`, context_digest: "2".repeat(64) }],
    workspace_scope: ["src/t1.ts"], workspace_head_sha: "e".repeat(64), wave_gate_run_id: "run.in-flight",
    wave_gate_authority_digest: "a".repeat(64), subject_digest: HEX };

  it("admits a Review Run with and without the field, and refuses a malformed one", () => {
    expect(reviewRunError(run, 0, [], "review_run")).toBeNull();
    expect(reviewRunError({ ...run, sealed_plan: NO_WAVE_PLAN }, 0, [], "review_run")).toBeNull();
    expect(reviewRunError({ ...run, sealed_plan: PLAN }, 0, [], "review_run")).toBeNull();
    expect(reviewRunError({ ...run, sealed_plan: "nope" }, 0, [], "review_run")).toContain("review_run.sealed_plan must be");
  });
});
