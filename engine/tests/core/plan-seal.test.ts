/**
 * The plan digest stored beside a Subject Digest (ADR-0091, loom#237): absent
 * means not sealed, null means the Wave has no plan, and a digest means sealed
 * to exactly those bytes. A record written before the field keeps loading, and
 * is never read as "the plan is unchanged".
 */
import { describe, expect, it } from "vitest";
import { reviewRunError } from "../../src/core/findings";
import { parseArtifactDigest } from "../../src/core/orchestration-contract";
import {
  acceptedReviewSeal,
  acceptedSubjectDigest,
  parseReviewSeal,
  parseSubjectDigest,
  planSealOf,
  subjectDigestOf,
} from "../../src/core/review-subject";
import { WAVE_REVIEWER_PROTOCOL_V4 } from "../../src/core/reviewer-contract";
import { parseTaskGraph } from "../../src/state-file-wire";
import { findingFixture } from "../fixtures/finding";
import { value } from "../fixtures/parse-result";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const HEX = "f".repeat(64);
const PLAN = value(parseArtifactDigest("d".repeat(64)));
const SUBJECT = subjectDigestOf({ task: "T1" });
const parse = (raw: Readonly<Record<string, unknown>>, current = true) => parseReviewSeal(raw, current, parseSubjectDigest);

describe("a stored review seal is read back as one of three plan seals", () => {
  it("tells not sealed, no plan and sealed apart", () => {
    expect(planSealOf(value(parse({})))).toEqual({ kind: "not-sealed" });
    expect(planSealOf(value(parse({ subject_digest: HEX })))).toEqual({ kind: "not-sealed" });
    expect(planSealOf(value(parse({ subject_digest: HEX, plan_digest: null })))).toEqual({ kind: "no-plan" });
    expect(planSealOf(value(parse({ subject_digest: HEX, plan_digest: PLAN })))).toEqual({ kind: "sealed", contentDigest: PLAN });
  });

  it("keeps exactly the fields the record stored", () => {
    expect(value(parse({ generation: 0 }))).toEqual({});
    expect(value(parse({ subject_digest: HEX, generation: 0 }))).toEqual({ subject_digest: HEX });
    expect(value(parse({ subject_digest: HEX, plan_digest: null }))).toEqual({ subject_digest: HEX, plan_digest: null });
  });

  it.each([
    ["a subject digest that is none", { subject_digest: "nope" }, "subject_digest"],
    ["a plan digest that is none", { subject_digest: HEX, plan_digest: "nope" }, "plan_digest"],
    ["a plan digest with no subject digest", { plan_digest: PLAN }, "subject_digest"],
  ])("refuses %s, naming the field", (_case, raw, field) => {
    const parsed = parse(raw);
    expect(parsed.ok ? "admitted" : parsed.error).toMatch(new RegExp(`^${field} must be`));
  });

  it("refuses any seal on a legacy record", () => {
    expect(parse({}, false)).toEqual({ ok: true, value: {} });
    expect(parse({ subject_digest: HEX }, false).ok).toBe(false);
    expect(parse({ plan_digest: null }, false).ok).toBe(false);
  });
});

describe("an acceptance seals the plan its Review Run recorded", () => {
  const task = { findings: [findingFixture("code-reviewer-1", "advisory", "src/t1.ts")] };
  const sealed = acceptedSubjectDigest(SUBJECT, task);

  it("copies the plan digest beside the sealed Subject Digest, and invents none", () => {
    expect(acceptedReviewSeal({ subject_digest: SUBJECT, plan_digest: PLAN }, task)).toEqual({ subject_digest: sealed, plan_digest: PLAN });
    expect(acceptedReviewSeal({ subject_digest: SUBJECT, plan_digest: null }, task)).toEqual({ subject_digest: sealed, plan_digest: null });
    expect(acceptedReviewSeal({ subject_digest: SUBJECT }, task)).toEqual({ subject_digest: sealed });
    expect(acceptedReviewSeal({}, task)).toEqual({});
  });

  it("leaves the Subject Digest what it was before the plan was sealed: the plan is compared on its own", () => {
    expect(acceptedReviewSeal({ subject_digest: SUBJECT, plan_digest: PLAN }, task).subject_digest)
      .toBe(acceptedReviewSeal({ subject_digest: SUBJECT }, task).subject_digest);
  });
});

describe("the State File keeps what a run on an earlier engine stored", () => {
  const acceptance = {
    generation: 0, packet_id: "1".repeat(64), head_sha: "e".repeat(64), scope: ["src/t1.ts"],
    run_id: "run.in-flight", authority_digest: "a".repeat(64), reviewer_protocol: WAVE_REVIEWER_PROTOCOL_V4, subject_digest: HEX,
  };
  const load = (authority: unknown) => {
    const graph = graphFixture([taskFixture({ id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [], status: "implemented", review_generation: 0, review_status: "passed" })]);
    const stored = { ...graph, tasks: graph.tasks.map((task) => ({ ...task, accepted_review_authority: authority })) };
    return parseTaskGraph(JSON.parse(JSON.stringify(stored)));
  };
  const loaded = (authority: unknown) => value(load(authority)).tasks[0]?.accepted_review_authority;

  it("loads an acceptance written without the field byte-identically, as not sealed", () => {
    const authority = loaded(acceptance);
    expect(JSON.stringify(authority)).toBe(JSON.stringify(acceptance));
    if (authority?.reviewer_protocol === undefined) throw new Error("the acceptance must load as a current one");
    expect(planSealOf(authority)).toEqual({ kind: "not-sealed" });
  });

  it.each([["no plan", null], ["a plan", PLAN]])("round-trips an acceptance sealed to %s", (_case, plan_digest) => {
    expect(loaded({ ...acceptance, plan_digest })).toEqual({ ...acceptance, plan_digest });
  });

  it("refuses a malformed plan digest, naming the field", () => {
    const refused = load({ ...acceptance, plan_digest: "nope" });
    expect(refused.ok ? "admitted" : refused.error).toContain("accepted_review_authority.plan_digest must be");
  });

  const run = { generation: 0, packet_id: "1".repeat(64), head_sha: "c".repeat(40), expected_agents: ["code-reviewer"], prior_finding_ids: [],
    reviewer_protocol: WAVE_REVIEWER_PROTOCOL_V4, evidence: [],
    slot_authority: [{ agent: "code-reviewer", slot_id: `wave-slot:${"1".repeat(32)}`, attempted: 1,
      request_id: `wave-request:${"1".repeat(32)}:1`, context_digest: "2".repeat(64) }],
    workspace_scope: ["src/t1.ts"], workspace_head_sha: "e".repeat(64), wave_gate_run_id: "run.in-flight",
    wave_gate_authority_digest: "a".repeat(64), subject_digest: HEX };

  it("admits a Review Run with and without the field, and refuses a malformed one", () => {
    expect(reviewRunError(run, 0, [], "review_run")).toBeNull();
    expect(reviewRunError({ ...run, plan_digest: null }, 0, [], "review_run")).toBeNull();
    expect(reviewRunError({ ...run, plan_digest: PLAN }, 0, [], "review_run")).toBeNull();
    expect(reviewRunError({ ...run, plan_digest: "nope" }, 0, [], "review_run")).toContain("review_run.plan_digest must be");
  });
});
