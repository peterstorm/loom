/** Reviews by the model that did them (ADR-0195): what counts as accepted, as verified, and for whom. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AttemptBackend } from "../../src/core/attempt-backend";
import {
  capturedOutcome, compareReviews, renderReviewComparison, verifiedCriticals,
  type ReviewAttempt, type RunReviews, type VerifierBallot,
} from "../../src/core/review-comparison";

const SONNET: AttemptBackend = { kind: "known", model: { provider: "claude", model: "sonnet" } };
const GEMINI: AttemptBackend = { kind: "known", model: { provider: "agy", model: "gemini" } };
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const payload = { findings: [
  { severity: "critical", file: "a.ts", line: 1, claim: "loses data" }, { severity: "advisory", file: "a.ts", line: 2, claim: "rename" },
  { severity: "advisory", file: "a.ts", line: 3, claim: "shorten" },
] };

describe("capturedOutcome", () => {
  it("reads what an accepted answer filed", () => {
    expect(capturedOutcome(bytes(payload), 1, false)).toEqual({ kind: "accepted", criticals: ["loses data"], advisories: 2 });
    expect(capturedOutcome(bytes({ findings: [] }), 2, false)).toEqual({ kind: "accepted", criticals: [], advisories: 0 });
  });

  it("takes an answer the slot asked again for as refused, however good it looks", () => {
    expect(capturedOutcome(bytes(payload), 1, true)).toEqual({ kind: "refused" });
  });

  it("says nothing yet of a first answer without a findings list, and refuses a last one", () => {
    expect(capturedOutcome(bytes("I found nothing."), 1, false)).toBeNull();
    expect(capturedOutcome(bytes("I found nothing."), 2, false)).toEqual({ kind: "refused" });
  });
});

const CRITICALS = [{ id: "T1:code-reviewer-1", agent: "code-reviewer", claim: "one" }, { id: "T1:code-reviewer-2", agent: "code-reviewer", claim: "two" }];
type Vote = "refuted" | "upheld" | "uncertain";
const ballot = (lens: string, votes: readonly Vote[] | null, panelRunId = "panel-1", findings = CRITICALS): VerifierBallot => ({
  brief: JSON.stringify({ panelRunId, lens, findings, attempt: 1 }),
  answer: votes === null ? null : JSON.stringify({ criterion: lens, verdicts: votes.map((verdict, index) => ({ finding_id: findings[index]!.id, verdict, reasoning: "because" })) }),
});

describe("verifiedCriticals", () => {
  it("counts a panel as its own rule does: a majority refutes, and nothing less", () => {
    expect(verifiedCriticals([ballot("reproduction", ["refuted", "refuted"]), ballot("intent", ["refuted", "upheld"]), ballot("security", ["upheld", "uncertain"])]))
      .toEqual([{ role: "code-reviewer", claim: "one", survived: false }, { role: "code-reviewer", claim: "two", survived: true }]);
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

  it.each([
    ["no JSON", "{"], ["no findings", JSON.stringify({ lens: "intent" })], ["an unknown lens", JSON.stringify({ lens: "taste", findings: CRITICALS })],
    ["a finding without a claim", JSON.stringify({ lens: "intent", findings: [{ id: "T1:a-1", agent: "a" }] })],
    ["a finding with a malformed id", JSON.stringify({ lens: "intent", findings: [{ id: "a", agent: "a", claim: "c" }] })],
  ])("reads nothing from a brief with %s", (_case, brief) => {
    expect(verifiedCriticals([{ brief, answer: "{}" }])).toEqual([]);
  });
});

const accepted = (role: string, backend: AttemptBackend | null, criticals: readonly string[] = [], advisories = 0): ReviewAttempt =>
  ({ role, backend, outcome: { kind: "accepted", criticals, advisories } });
const refused = (role: string, backend: AttemptBackend | null): ReviewAttempt => ({ role, backend, outcome: { kind: "refused" } });
const run = (attempts: readonly ReviewAttempt[], verified: RunReviews["verified"] = []): RunReviews => ({ attempts, verified });

describe("compareReviews", () => {
  it("credits each model with its own attempts and with what became of its criticals", () => {
    const models = compareReviews([
      run([refused("code-reviewer", GEMINI), accepted("code-reviewer", SONNET, ["holds", "falls", "open"], 2), accepted("comment-analyzer", GEMINI)],
        [{ role: "code-reviewer", claim: "holds", survived: true }, { role: "code-reviewer", claim: "falls", survived: false }]),
      run([accepted("code-reviewer", SONNET)]),
    ]);
    expect(models).toEqual([
      { model: "claude/sonnet", counts: { accepted: 2, refused: 0, criticals: 3, survived: 1, refuted: 1, unverified: 1, advisories: 2 }, roles: [
        { role: "code-reviewer", counts: { accepted: 2, refused: 0, criticals: 3, survived: 1, refuted: 1, unverified: 1, advisories: 2 } }] },
      { model: "agy/gemini", counts: { accepted: 1, refused: 1, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 }, roles: [
        { role: "code-reviewer", counts: { accepted: 0, refused: 1, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 } },
        { role: "comment-analyzer", counts: { accepted: 1, refused: 0, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 } }] },
    ]);
  });

  it("credits nobody with a claim two answers of a role filed, or a verdict of another role", () => {
    const [one, other] = compareReviews([run([accepted("code-reviewer", SONNET, ["same"]), accepted("code-reviewer", GEMINI, ["same"])],
      [{ role: "code-reviewer", claim: "same", survived: true }])]);
    expect([one?.counts.unverified, other?.counts.unverified]).toEqual([1, 1]);
    expect(compareReviews([run([accepted("code-reviewer", SONNET, ["same"])], [{ role: "comment-analyzer", claim: "same", survived: true }])])[0]?.counts.unverified).toBe(1);
  });

  it("matches a claim over its whitespace, counts a repeated one once, and lets a refutation stand over an earlier vote", () => {
    const [model] = compareReviews([run([accepted("code-reviewer", SONNET, ["two\n lines", "two lines"])],
      [{ role: "code-reviewer", claim: "two lines", survived: true }, { role: "code-reviewer", claim: "two  lines", survived: false }])]);
    expect(model?.counts).toMatchObject({ criticals: 1, survived: 0, refuted: 1, unverified: 0 });
  });

  it("puts what no run names last, however much of it there is", () => {
    const models = compareReviews([run([accepted("a", null), accepted("a", { kind: "unknown", reason: "none" }), accepted("a", GEMINI), accepted("a", SONNET)])]);
    expect(models.map(({ model, counts }) => [model, counts.accepted])).toEqual([["agy/gemini", 1], ["claude/sonnet", 1], [null, 2]]);
  });

  it("loses and invents nothing: every critical is survived, refuted or unverified, and every attempt is in one row", () => {
    const claim = fc.constantFrom("one", "two", "three");
    const role = fc.constantFrom("code-reviewer", "comment-analyzer");
    const attempt = fc.tuple(role, fc.constantFrom(SONNET, GEMINI, null), fc.option(fc.uniqueArray(claim)))
      .map(([name, backend, criticals]) => criticals === null ? refused(name, backend) : accepted(name, backend, criticals));
    const verified = fc.record({ role, claim, survived: fc.boolean() });
    const runs = fc.array(fc.record({ attempts: fc.array(attempt), verified: fc.array(verified) }));
    fc.assert(fc.property(runs, (all) => {
      const models = compareReviews(all);
      const attempts = all.flatMap((one) => one.attempts);
      expect(models.reduce((sum, { counts }) => sum + counts.accepted + counts.refused, 0)).toBe(attempts.length);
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
      "model            accepted  refused  criticals  survived  refuted  unverified  advisories",
      "claude/sonnet           1        0          1         0        0           1          12",
      "  code-reviewer         1        0          1         0        0           1          12",
      "not recorded            1        0          0         0        0           0           0",
      "  a                     1        0          0         0        0           0           0",
      "",
      "survived, refuted: what a refutation panel said of the criticals. unverified: no panel finished over them.",
    ]);
  });
});
