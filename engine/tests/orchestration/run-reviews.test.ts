/** Reading a run's reviews (ADR-0195): a run that cannot be read whole says why, and is never read in part. */
import { describe, expect, it } from "vitest";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import type { RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { readRunReviews, type ReviewRunAuthority } from "../../src/orchestration/run-reviews";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { value } from "../fixtures/parse-result";

const request = (slotId: string, role: AgentRequestAuthority["role"], program: AgentRequestAuthority["program"]): AgentRequestAuthority =>
  agentRequestAuthority("run.read", { requestId: `request:${slotId}`, slotId, role, program });
const REVIEW = request("review", "code-reviewer", "standalone-review");
const BALLOT = request("ballot", "review-verifier-agent", "refutation-panel");
const ok = <T>(read: T) => ({ ok: true, value: read }) as const;
const broken = (field: string) => ({ ok: false, error: { kind: "invalid-run-directory", field, message: `${field} is unreadable` } }) as const;
const text = (raw: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(raw));

const filed = { severity: "critical", file: "a.ts", line: 1, claim: "loses data" };
const brief = { lens: "intent", findings: [{ id: "standalone-review:code-reviewer-1", agent: "code-reviewer", file: "a.ts", line: 1, claim: "loses data" }] };
const verdict = { criterion: "intent", verdicts: [{ finding_id: "standalone-review:code-reviewer-1", verdict: "upheld", reasoning: "because" }] };

type Read = Parameters<typeof readRunReviews>[0];
type Packet = Extract<ReturnType<RunDirHandle["readContext"]>, { ok: true }>["value"];

/** A run with one review and one verifier of it, in which `faults` cannot be read. */
const run = (faults: Partial<Read> = {}): Read => ({
  runId: REVIEW.runId,
  readIssuedRequests: () => ok([BALLOT, REVIEW]),
  readRequestAttempt: () => ok({ kind: "captured", spawn: null }),
  readTranscriptBytes: ({ requestId }) => ok(text(requestId === REVIEW.requestId ? { findings: [filed] } : verdict)),
  readArtifactBytes: () => ok(null),
  readContext: () => ok({ fixedContext: [{ label: "other", bytes: [] }, { label: "refutation-authority", bytes: [...text(brief)] }] } as unknown as Packet),
  ...faults,
});
const AUTHORITY: ReviewRunAuthority = { admission: () => "admitted", carriedFrom: ["run.earlier"] };

describe("readRunReviews", () => {
  it("reads the reviews and what the panel said of them", () => {
    expect(value(readRunReviews(run(), AUTHORITY))).toEqual({
      runId: REVIEW.runId, carriedFrom: ["run.earlier"],
      attempts: [{ role: "code-reviewer", backend: null, outcome: { kind: "accepted", criticals: [{ claim: "loses data", file: "a.ts", line: 1 }], advisories: 0 } }],
      verified: [{ role: "code-reviewer", claim: "loses data", file: "a.ts", line: 1, survived: true }],
    });
  });

  it("counts the attempts of a slot that was restarted as refused, and takes the restarted verifier's vote (ADR-0204)", () => {
    const restarted = (request: AgentRequestAuthority): AgentRequestAuthority =>
      ({ ...request, slotId: `${request.slotId}:restart-1`, requestId: `${request.requestId}:restart-1` }) as AgentRequestAuthority;
    const refuted = { ...verdict, verdicts: [{ ...verdict.verdicts[0], verdict: "refuted" }] };
    const answers: Readonly<Record<string, unknown>> = { [BALLOT.requestId]: verdict, [restarted(BALLOT).requestId]: refuted };
    const read = value(readRunReviews(run({
      readIssuedRequests: () => ok([restarted(BALLOT), restarted(REVIEW), { ...BALLOT, attempt: 2 }, { ...REVIEW, attempt: 2 }]),
      readTranscriptBytes: ({ requestId }) => ok(text(answers[requestId] ?? { findings: [filed] })),
    }), AUTHORITY));
    expect(read.attempts.map(({ outcome }) => outcome.kind)).toEqual(["refused", "accepted"]);
    expect(read.verified.map(({ survived }) => survived)).toEqual([false]);
  });

  it("takes a verifier without an answer, or whose packet holds no brief, for no vote", () => {
    const unanswered = run({ readRequestAttempt: ({ requestId }) => ok(requestId === REVIEW.requestId ? { kind: "captured", spawn: null } : { kind: "unspawned" }) });
    expect(value(readRunReviews(unanswered, AUTHORITY)).verified).toEqual([]);
    expect(value(readRunReviews(run({ readContext: () => ok({ fixedContext: [] } as unknown as Packet) }), AUTHORITY)).verified).toEqual([]);
  });

  const only = (failing: AgentRequestAuthority, field: string) => <T>(whole: (asked: AgentRequestAuthority) => T) =>
    (asked: AgentRequestAuthority) => asked.requestId === failing.requestId ? broken(field) : whole(asked);
  it.each<[string, Partial<Read>]>([
    ["requests", { readIssuedRequests: () => broken("requests") }],
    ["review-attempt", { readRequestAttempt: only(REVIEW, "review-attempt")(run().readRequestAttempt) }],
    ["review-answer", { readTranscriptBytes: only(REVIEW, "review-answer")(run().readTranscriptBytes) }],
    ["packet", { readContext: () => broken("packet") }],
    ["ballot-attempt", { readRequestAttempt: only(BALLOT, "ballot-attempt")(run().readRequestAttempt) }],
    ["ballot-answer", { readTranscriptBytes: only(BALLOT, "ballot-answer")(run().readTranscriptBytes) }],
  ])("says that it could not read the %s", (field, faults) => {
    expect(readRunReviews(run(faults), AUTHORITY)).toEqual(broken(field));
  });
});
