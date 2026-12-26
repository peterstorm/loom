/** Reviews by the model that did them (ADR-0195): what counts as accepted, as verified, and for whom. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AttemptBackend } from "../../src/core/attempt-backend";
import {
  capturedOutcome, compareReviews, renderReviewComparison, standaloneAdmissions, verifiedCriticals,
  type FiledCritical, type ReviewAttempt, type RunReviews, type VerifierBallot,
} from "../../src/core/review-comparison";

const SONNET: AttemptBackend = { kind: "known", model: { provider: "claude", model: "sonnet" } };
const GEMINI: AttemptBackend = { kind: "known", model: { provider: "agy", model: "gemini" } };
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const payload = { findings: [
  { severity: "critical", file: "a.ts", line: 1, claim: "loses data" }, { severity: "advisory", file: "a.ts", line: 2, claim: "rename" },
  { severity: "advisory", file: "a.ts", line: 3, claim: "shorten" },
] };

/** A critical filed at one place, unless the test says where. */
const at = (claim: string, line: number | null = 1, file: string | null = "a.ts"): FiledCritical => ({ claim, file, line });

describe("capturedOutcome", () => {
  it("reads what an admitted answer filed", () => {
    expect(capturedOutcome(bytes(payload), "admitted", false)).toEqual({ kind: "accepted", criticals: [at("loses data")], advisories: 2 });
    expect(capturedOutcome(bytes({ findings: [{ severity: "critical", claim: "nowhere" }] }), "admitted", false))
      .toEqual({ kind: "accepted", criticals: [at("nowhere", null, null)], advisories: 0 });
    expect(capturedOutcome(bytes({ findings: [] }), "admitted", false)).toEqual({ kind: "accepted", criticals: [], advisories: 0 });
  });

  it("takes an answer Loom refused, or asked again for, as refused, however good it looks", () => {
    expect(capturedOutcome(bytes(payload), "refused", false)).toEqual({ kind: "refused" });
    expect(capturedOutcome(bytes(payload), "undecided", true)).toEqual({ kind: "refused" });
  });

  it("says nothing of an answer nobody decided about, or of an admitted one without a findings list", () => {
    expect(capturedOutcome(bytes(payload), "undecided", false)).toBeNull();
    expect(capturedOutcome(bytes("I found nothing."), "admitted", false)).toBeNull();
  });
});

describe("standaloneAdmissions", () => {
  it("knows what the checkpoint accepted, what ended the review, and nothing of the rest", () => {
    const decided = standaloneAdmissions({ kind: "terminal-blocked", accepted: [{ slotId: "s", requestId: "r:1" }], failed: { requestId: "r:2" } });
    expect(["r:1", "r:2", "r:3"].map((id) => decided?.(id))).toEqual(["admitted", "refused", "undecided"]);
    expect(standaloneAdmissions({ kind: "done", accepted: [] })?.("r:1")).toBe("undecided");
  });

  it("takes a malformed entry for no decision", () => {
    expect(standaloneAdmissions({ accepted: ["r:1", {}], failed: "r:1" })?.("r:1")).toBe("undecided");
  });

  it.each([[null], [{}], [{ accepted: "r:1" }]])("reads no other document: %j", (raw) => {
    expect(standaloneAdmissions(raw)).toBeNull();
  });
});

const CRITICALS = [{ id: "T1:code-reviewer-1", agent: "code-reviewer", ...at("one") }, { id: "T1:code-reviewer-2", agent: "code-reviewer", ...at("two", null, null) }];
type Vote = "refuted" | "upheld" | "uncertain";
const ballot = (lens: string, votes: readonly Vote[] | null, panelRunId = "panel-1", findings = CRITICALS): VerifierBallot => ({
  brief: { panelRunId, lens, findings, attempt: 1 },
  answer: votes === null ? null : JSON.stringify({ criterion: lens, verdicts: votes.map((verdict, index) => ({ finding_id: findings[index]!.id, verdict, reasoning: "because" })) }),
});

describe("verifiedCriticals", () => {
  it("counts a panel as its own rule does: a majority refutes, and nothing less", () => {
    expect(verifiedCriticals([ballot("reproduction", ["refuted", "refuted"]), ballot("intent", ["refuted", "upheld"]), ballot("security", ["upheld", "uncertain"])]))
      .toEqual([{ role: "code-reviewer", ...at("one"), survived: false }, { role: "code-reviewer", ...at("two", null, null), survived: true }]);
  });

  it("says nothing while one lens has no valid verdict", () => {
    const rest = [ballot("reproduction", ["refuted", "refuted"]), ballot("intent", ["refuted", "refuted"])];
    expect(verifiedCriticals([...rest, ballot("security", null)])).toEqual([]);
    expect(verifiedCriticals([...rest, ballot("security", ["refuted"])])).toEqual([]);
  });

  it("takes a lens's retry for its first answer that was refused", () => {
    expect(verifiedCriticals([ballot("reproduction", ["upheld"]), ballot("reproduction", ["refuted", "upheld"])]).map(({ survived }) => survived)).toEqual([false, true]);
  });

  it("keeps two panels of a run apart", () => {
    expect(verifiedCriticals([ballot("intent", ["upheld", "upheld"]), ballot("intent", ["refuted", "refuted"], "panel-2")]).map(({ survived }) => survived))
      .toEqual([true, true, false, false]);
  });

  const briefed = { id: "T1:a-1", agent: "a", ...at("c") };
  const upheld = JSON.stringify({ criterion: "intent", verdicts: [{ finding_id: "T1:a-1", verdict: "upheld", reasoning: "because" }] });

  it("reads a brief whose critical names no place", () => {
    expect(verifiedCriticals([{ brief: { lens: "intent", findings: [{ ...briefed, file: null, line: null }] }, answer: upheld }])).toHaveLength(1);
  });

  it.each<[string, unknown]>([
    ["that is no record", null], ["without findings", { lens: "intent" }], ["of an unknown lens", { lens: "taste", findings: [briefed] }],
    ["whose finding is no record", { lens: "intent", findings: [briefed, null] }],
    ...([["id", "a"], ["agent", null], ["claim", null], ["file", 1], ["line", "1"]] as const).map(([field, wrong]): [string, unknown] =>
      [`whose finding has a malformed ${field}`, { lens: "intent", findings: [{ ...briefed, [field]: wrong }] }]),
  ])("reads nothing from a brief %s", (_case, brief) => {
    expect(verifiedCriticals([{ brief, answer: upheld }])).toEqual([]);
  });
});

const accepted = (role: string, backend: AttemptBackend | null, criticals: readonly (string | FiledCritical)[] = [], advisories = 0): ReviewAttempt =>
  ({ role, backend, outcome: { kind: "accepted", criticals: criticals.map((critical) => typeof critical === "string" ? at(critical) : critical), advisories } });
const refused = (role: string, backend: AttemptBackend | null): ReviewAttempt => ({ role, backend, outcome: { kind: "refused" } });
const failed = (role: string, backend: AttemptBackend | null): ReviewAttempt => ({ role, backend, outcome: { kind: "failed" } });
const voted = (role: string, critical: string | FiledCritical, survived: boolean): RunReviews["verified"][number] =>
  ({ role, survived, ...typeof critical === "string" ? at(critical) : critical });
const run = (attempts: readonly ReviewAttempt[], verified: RunReviews["verified"] = [], runId = "run.one", carriedFrom: readonly string[] = []): RunReviews =>
  ({ runId, carriedFrom, attempts, verified });

describe("compareReviews", () => {
  it("credits each model with its own attempts and with what became of its criticals", () => {
    const models = compareReviews([
      run([refused("code-reviewer", GEMINI), failed("comment-analyzer", GEMINI), accepted("code-reviewer", SONNET, ["holds", "falls", "open"], 2), accepted("comment-analyzer", GEMINI)],
        [voted("code-reviewer", "holds", true), voted("code-reviewer", "falls", false)]),
      run([accepted("code-reviewer", SONNET)], [], "run.two"),
    ]);
    expect(models).toEqual([
      { model: "claude/sonnet", counts: { accepted: 2, refused: 0, failed: 0, criticals: 3, survived: 1, refuted: 1, unverified: 1, advisories: 2 }, roles: [
        { role: "code-reviewer", counts: { accepted: 2, refused: 0, failed: 0, criticals: 3, survived: 1, refuted: 1, unverified: 1, advisories: 2 } }] },
      { model: "agy/gemini", counts: { accepted: 1, refused: 1, failed: 1, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 }, roles: [
        { role: "code-reviewer", counts: { accepted: 0, refused: 1, failed: 0, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 } },
        { role: "comment-analyzer", counts: { accepted: 1, refused: 0, failed: 1, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 } }] },
    ]);
  });

  it("credits nobody with a claim two answers of a role filed, or a verdict of another role", () => {
    const [one, other] = compareReviews([run([accepted("code-reviewer", SONNET, ["same"]), accepted("code-reviewer", GEMINI, ["same"])],
      [voted("code-reviewer", "same", true)])]);
    expect([one?.counts.unverified, other?.counts.unverified]).toEqual([1, 1]);
    expect(compareReviews([run([accepted("code-reviewer", SONNET, ["same"])], [voted("comment-analyzer", "same", true)])])[0]?.counts.unverified).toBe(1);
  });

  it("tells one claim at two places apart", () => {
    const [model] = compareReviews([run([accepted("code-reviewer", SONNET, [at("same", 1), at("same", 2), at("same", 1, "b.ts")])],
      [voted("code-reviewer", at("same", 1), true), voted("code-reviewer", at("same", 2), false)])]);
    expect(model?.counts).toMatchObject({ criticals: 3, survived: 1, refuted: 1, unverified: 1 });
  });

  it("credits a carried review with the vote of the run that carried it, and the nearest one when several filed the critical", () => {
    const vote = [voted("code-reviewer", "held", true)];
    const counts = (runs: readonly RunReviews[]) => compareReviews(runs).map(({ model, counts: { survived, unverified } }) => [model, survived, unverified]);
    const [first, second] = [run([accepted("code-reviewer", SONNET, ["held"])], [], "run.first"), run([accepted("code-reviewer", GEMINI, ["held"])], [], "run.second")];

    expect(counts([first, run([], vote, "run.last", ["run.first"])])).toEqual([["claude/sonnet", 1, 0]]);
    expect(counts([first, run([], vote, "run.last")])).toEqual([["claude/sonnet", 0, 1]]);
    expect(counts([first, second, run([], vote, "run.last", ["run.first", "run.second"])])).toEqual([["agy/gemini", 1, 0], ["claude/sonnet", 0, 1]]);
    expect(counts([first, run([accepted("code-reviewer", GEMINI, ["held"])], vote, "run.last", ["run.first"])])).toEqual([["agy/gemini", 1, 0], ["claude/sonnet", 0, 1]]);
  });

  it("matches a claim over its whitespace, counts a repeated one once, and lets a refutation stand over an earlier vote", () => {
    const [model] = compareReviews([run([accepted("code-reviewer", SONNET, ["two\n lines", "two lines"])],
      [voted("code-reviewer", "two lines", true), voted("code-reviewer", "two  lines", false)])]);
    expect(model?.counts).toMatchObject({ criticals: 1, survived: 0, refuted: 1, unverified: 0 });
  });

  it("puts what no run names last, however much of it there is", () => {
    const models = compareReviews([run([accepted("a", null), accepted("a", { kind: "unknown", reason: "none" }), accepted("a", GEMINI), accepted("a", SONNET)])]);
    expect(models.map(({ model, counts }) => [model, counts.accepted])).toEqual([["agy/gemini", 1], ["claude/sonnet", 1], [null, 2]]);
  });

  it("loses and invents nothing: every critical is survived, refuted or unverified, and every attempt is in one row", () => {
    const claim = fc.constantFrom("one", "two", "three");
    const role = fc.constantFrom("code-reviewer", "comment-analyzer");
    const answered = fc.oneof(fc.constantFrom("refused", "failed"), fc.uniqueArray(claim));
    const attempt = fc.tuple(role, fc.constantFrom(SONNET, GEMINI, null), answered).map(([name, backend, criticals]) =>
      criticals === "refused" ? refused(name, backend) : criticals === "failed" ? failed(name, backend) : accepted(name, backend, criticals as readonly string[]));
    const vote = fc.tuple(role, claim, fc.boolean()).map(([name, critical, survived]) => voted(name, critical, survived));
    const names = ["run.a", "run.b", "run.c"];
    const runs = fc.uniqueArray(fc.record({
      runId: fc.constantFrom(...names), carriedFrom: fc.subarray(names), attempts: fc.array(attempt), verified: fc.array(vote),
    }), { selector: ({ runId }) => runId });
    fc.assert(fc.property(runs, (all) => {
      const models = compareReviews(all);
      const attempts = all.flatMap((one) => one.attempts);
      expect(models.reduce((sum, { counts }) => sum + counts.accepted + counts.refused + counts.failed, 0)).toBe(attempts.length);
      for (const { counts, roles } of models) {
        expect(counts.survived + counts.refuted + counts.unverified).toBe(counts.criticals);
        expect(roles.reduce((sum, entry) => sum + entry.counts.criticals, 0)).toBe(counts.criticals);
      }
      expect(compareReviews([...all].reverse())).toEqual(models);
    }));
  });
});

describe("renderReviewComparison", () => {
  it("lines up a row per model and per role, and is nothing without a review", () => {
    expect(renderReviewComparison([])).toBeNull();
    expect(renderReviewComparison(compareReviews([run([accepted("code-reviewer", SONNET, ["open"], 12), accepted("a", null)])]))?.split("\n")).toEqual([
      "model            accepted  refused  failed  criticals  survived  refuted  unverified  advisories",
      "claude/sonnet           1        0       0          1         0        0           1          12",
      "  code-reviewer         1        0       0          1         0        0           1          12",
      "not recorded            1        0       0          0         0        0           0           0",
      "  a                     1        0       0          0         0        0           0           0",
      "",
      "refused: Loom did not accept the answer. failed: the child ended without one.",
      "survived, refuted: what a refutation panel said of the criticals. unverified: no panel finished over them, or two answers of one role filed the same.",
    ]);
  });
});
