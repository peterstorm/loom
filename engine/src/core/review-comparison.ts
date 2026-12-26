/**
 * Reviews compared by the model that did them (ADR-0195): how many of its
 * attempts were accepted, and what a Refutation Panel left of the criticals it
 * filed. A reading of finished evidence; nothing is decided by it.
 *
 * A panel's vote is credited to the answer that filed the critical: one of the
 * panel's own run or, when a Wave Gate carried the review in, of the run it was
 * carried from. Where two answers of a role filed the same critical, and where
 * no panel finished over it, it counts as unverified: a guess would favour a model.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import { z } from "zod";
import type { AttemptBackend } from "./attempt-backend";
import { oneLine } from "./json-escaped-bytes";
import { nonEmpty } from "./orchestration-contract/identity";
import { compareStrings } from "./ordering";
import { readRejectedAttemptFindings } from "./rejected-attempt-findings";
import {
  countRefutationVotes, defaultRefutationThreshold, parseRefutationVerdict, parseWaveFindingId, REVIEW_LENSES,
  type LensJudgement, type WaveFindingId,
} from "./review-panel";

/** A critical as its reviewer filed it: the claim, and where it points. */
export type FiledCritical = Readonly<{ claim: string; file: string | null; line: number | null }>;

/** What became of one attempt of a reviewer. `failed` is a child that ended without a result, so nothing was judged. */
export type ReviewAttemptOutcome =
  | Readonly<{ kind: "failed" }>
  | Readonly<{ kind: "refused" }>
  | Readonly<{ kind: "accepted"; criticals: readonly FiledCritical[]; advisories: number }>;

/** What Loom decided about a captured answer, or that it has not, or that this can no longer be told. */
export type ReviewAdmission = "admitted" | "refused" | "undecided";

const standaloneDecisionsSchema = z.object({
  accepted: z.array(z.object({ requestId: z.string() })),
  failed: z.object({ requestId: z.string() }).optional(),
});

/** What the checkpoint of a standalone review decided about each request, or null when `raw` is no such checkpoint. */
export function standaloneAdmissions(raw: unknown): ((requestId: string) => ReviewAdmission) | null {
  const decided = standaloneDecisionsSchema.safeParse(raw).data;
  if (decided === undefined) return null;
  const accepted = new Set(decided.accepted.map(({ requestId }) => requestId));
  return (requestId) => accepted.has(requestId) ? "admitted" : decided.failed?.requestId === requestId ? "refused" : "undecided";
}

export type ReviewAttempt = Readonly<{ role: string; backend: AttemptBackend | null; outcome: ReviewAttemptOutcome }>;

/** A critical a finished panel voted on. */
export type VerifiedCritical = FiledCritical & Readonly<{ role: string; survived: boolean }>;

/** One run: its reviewers' attempts, what its panels said, and the runs it carried reviews from, oldest first. */
export type RunReviews = Readonly<{
  runId: string;
  carriedFrom: readonly string[];
  attempts: readonly ReviewAttempt[];
  verified: readonly VerifiedCritical[];
}>;

/**
 * The outcome of a captured answer, or null when none can be told. An answer its
 * slot asked again for was refused, whatever can still be asked about it. An
 * admitted one without a findings list is older than those lists.
 */
export function capturedOutcome(answer: Uint8Array, admission: ReviewAdmission, retried: boolean): ReviewAttemptOutcome | null {
  if (retried || admission === "refused") return Object.freeze({ kind: "refused" });
  const { kind, readable } = readRejectedAttemptFindings(answer);
  if (admission === "undecided" || kind === "guessed") return null;
  const criticals = readable.filter(({ severity }) => severity === "critical")
    .map(({ claim, location }): FiledCritical => Object.freeze({ claim, file: location?.file ?? null, line: location?.line ?? null }));
  return Object.freeze({ kind: "accepted", criticals: Object.freeze(criticals), advisories: readable.length - criticals.length });
}

// ─── What the panels said ─────────────────────────────────────────────────

const panelBriefSchema = z.object({
  panelRunId: z.string().optional(),
  lens: z.enum(REVIEW_LENSES),
  findings: z.array(z.object({
    id: z.custom<WaveFindingId>((id) => parseWaveFindingId(id) !== null),
    agent: z.string(), claim: z.string(), file: z.string().nullable(), line: z.number().nullable(),
  })).readonly(),
});
type PanelBrief = Readonly<z.infer<typeof panelBriefSchema>>;

/** One verifier request: the brief its packet held, as JSON, and the answer the run kept, if any. */
export type VerifierBallot = Readonly<{ brief: string; answer: string | null }>;

/** The brief `text` holds, or undefined when it holds none. */
function parsePanelBrief(text: string): PanelBrief | undefined {
  try {
    return panelBriefSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** The verifiers of one panel are given the same Findings under the same panel run. */
const panelOf = ({ panelRunId, findings }: PanelBrief): string => JSON.stringify([panelRunId, findings]);

/** What one panel said of each critical, or nothing while a lens of it has no valid verdict. */
function panelVerdicts(verifiers: readonly Readonly<{ brief: PanelBrief; answer: string | null }>[]): readonly VerifiedCritical[] {
  const criticals = verifiers[0]?.brief.findings ?? [];
  const lenses = [...new Set(verifiers.map(({ brief }) => brief.lens))];
  const verdicts = lenses.flatMap((lens) => {
    const valid = verifiers.flatMap(({ brief, answer }) => {
      if (brief.lens !== lens || answer === null) return [];
      const verdict = parseRefutationVerdict(answer, lens, criticals.map(({ id }) => id));
      return verdict.ok ? [verdict.value.entries] : [];
    }).at(-1);
    return valid === undefined ? [] : [{ lens, entries: valid }];
  });
  if (verdicts.length !== lenses.length) return [];
  return criticals.map(({ id, agent, claim, file, line }) => {
    const judgements = verdicts.flatMap(({ lens, entries }): readonly LensJudgement[] =>
      entries.filter(({ findingId }) => findingId === id).map((entry) => ({ lens, entry })));
    const { survives } = countRefutationVotes(judgements, defaultRefutationThreshold(lenses.length));
    return Object.freeze({ role: agent, claim, file, line, survived: survives });
  });
}

/** Every critical a finished panel of the run voted on, from its verifiers' ballots in attempt order. */
export function verifiedCriticals(ballots: readonly VerifierBallot[]): readonly VerifiedCritical[] {
  const read = ballots.flatMap(({ brief, answer }) => {
    const parsed = parsePanelBrief(brief);
    return parsed === undefined ? [] : [{ brief: parsed, answer }];
  });
  return Object.freeze([...new Set(read.map(({ brief }) => panelOf(brief)))]
    .flatMap((panel) => panelVerdicts(read.filter(({ brief }) => panelOf(brief) === panel))));
}

// ─── The comparison ───────────────────────────────────────────────────────

const COUNTS = ["accepted", "refused", "failed", "criticals", "survived", "refuted", "unverified", "advisories"] as const;
export type ReviewCounts = Readonly<Record<(typeof COUNTS)[number], number>>;

/** One model's reviews, and the same per role. `model` is null for every review whose model the run does not name. */
export type ModelReviews = Readonly<{ model: string | null; counts: ReviewCounts; roles: readonly Readonly<{ role: string; counts: ReviewCounts }>[] }>;

type Tallied = Readonly<{ model: string | null; role: string; counts: ReviewCounts }>;

const NONE: ReviewCounts = Object.freeze({ accepted: 0, refused: 0, failed: 0, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 });
const total = (all: readonly Tallied[]): ReviewCounts => Object.freeze(all.reduce<ReviewCounts>((sum, { counts }) => ({
  accepted: sum.accepted + counts.accepted, refused: sum.refused + counts.refused, failed: sum.failed + counts.failed, criticals: sum.criticals + counts.criticals,
  survived: sum.survived + counts.survived, refuted: sum.refuted + counts.refuted,
  unverified: sum.unverified + counts.unverified, advisories: sum.advisories + counts.advisories,
}), NONE));

const modelOf = (backend: AttemptBackend | null): string | null =>
  backend?.kind === "known" ? `${backend.model.provider}/${backend.model.model}` : null;

/** One spelling per critical, so that a reviewer's and a panel's copy of it compare equal. */
const criticalKey = ({ claim, file, line }: FiledCritical): string => JSON.stringify([oneLine(claim), file, line]);

/** The criticals of `outcome`, each once. */
const filedKeys = (outcome: ReviewAttemptOutcome): readonly string[] =>
  outcome.kind === "accepted" ? [...new Set(outcome.criticals.map(criticalKey))] : [];

type CreditedVote = Readonly<{ attempt: ReviewAttempt; key: string; survived: boolean }>;

/** What the panels of `run` said, each vote with the one answer that filed its critical: of this run, else of the nearest it carried from. */
function creditedVotes(run: RunReviews, runs: readonly RunReviews[]): readonly CreditedVote[] {
  const chain = [run, ...[...run.carriedFrom].reverse().flatMap((runId) => runs.filter((other) => other.runId === runId))];
  return run.verified.flatMap(({ role, survived, ...critical }) => {
    const key = criticalKey(critical);
    const filed = chain.map(({ attempts }) => attempts.filter((attempt) => attempt.role === role && filedKeys(attempt.outcome).includes(key)))
      .find((attempts) => attempts.length > 0) ?? [];
    return filed.length === 1 ? filed.map((attempt) => ({ attempt, key, survived })) : [];
  });
}

function tallyAttempt(attempt: ReviewAttempt, votes: readonly CreditedVote[]): Tallied {
  const { role, backend, outcome } = attempt;
  const counts = match(outcome)
    .with({ kind: "failed" }, () => ({ ...NONE, failed: 1 }))
    .with({ kind: "refused" }, () => ({ ...NONE, refused: 1 }))
    .with({ kind: "accepted" }, ({ advisories }) => {
      const keys = filedKeys(outcome);
      const own = votes.filter((vote) => vote.attempt === attempt);
      const voted = [...new Set(own.map(({ key }) => key))];
      // A refuted critical is retired, so an earlier panel's vote for it no longer stands.
      const survived = voted.filter((key) => own.every((vote) => vote.key !== key || vote.survived)).length;
      return { ...NONE, accepted: 1, criticals: keys.length, survived, refuted: voted.length - survived, unverified: keys.length - voted.length, advisories };
    })
    .exhaustive();
  return Object.freeze({ model: modelOf(backend), role, counts });
}

/** The reviews of `runs` by model: the one with most accepted reviews first, the ones of no known model last. */
export function compareReviews(runs: readonly RunReviews[]): readonly ModelReviews[] {
  const votes = runs.flatMap((run) => creditedVotes(run, runs));
  const tallied = runs.flatMap(({ attempts }) => attempts.map((attempt) => tallyAttempt(attempt, votes)));
  return Object.freeze([...new Set(tallied.map(({ model }) => model))].map((model): ModelReviews => {
    const own = tallied.filter((entry) => entry.model === model);
    const roles = [...new Set(own.map(({ role }) => role))].sort(compareStrings)
      .map((role) => Object.freeze({ role, counts: total(own.filter((entry) => entry.role === role)) }));
    return Object.freeze({ model, counts: total(own), roles: Object.freeze(roles) });
  }).sort((one, other) =>
    Number(one.model === null) - Number(other.model === null) || other.counts.accepted - one.counts.accepted ||
    compareStrings(one.model ?? "", other.model ?? "")));
}

const LEGEND = [
  "refused: Loom did not accept the answer. failed: the child ended without one.",
  "survived, refuted: what a refutation panel said of the criticals. unverified: no panel finished over them, or two answers of one role filed the same.",
] as const;

/** The comparison as a table, or null when there is nothing to compare. */
export function renderReviewComparison(models: readonly ModelReviews[]): string | null {
  if (nonEmpty(models) === null) return null;
  const cells = (name: string, counts: ReviewCounts): readonly string[] => [name, ...COUNTS.map((count) => String(counts[count]))];
  const rows = [
    ["model", ...COUNTS],
    ...models.flatMap(({ model, counts, roles }) => [cells(model ?? "not recorded", counts), ...roles.map((entry) => cells(`  ${entry.role}`, entry.counts))]),
  ];
  const width = (column: number): number => Math.max(...rows.map((row) => row[column]?.length ?? 0));
  const table = rows.map((row) => row.map((cell, column) => column === 0 ? cell.padEnd(width(column)) : cell.padStart(width(column))).join("  "));
  return [...table, "", ...LEGEND].join("\n");
}
