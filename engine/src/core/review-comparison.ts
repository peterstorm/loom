/**
 * Reviews compared by the model that did them (ADR-0195): how many of its
 * attempts were accepted, and what a Refutation Panel left of the criticals it
 * filed. A reading of finished evidence; nothing is decided by it.
 *
 * A critical is credited to a reviewer only when exactly one accepted answer of
 * its role in the run filed that claim. Where two did, and where no panel
 * finished over it, it counts as unverified: a guess would favour a model.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import type { AttemptBackend } from "./attempt-backend";
import { oneLine } from "./json-escaped-bytes";
import { nonEmpty } from "./orchestration-contract/identity";
import { compareStrings } from "./ordering";
import { isRecord } from "./plain-record";
import { readRejectedAttemptFindings } from "./rejected-attempt-findings";
import {
  countRefutationVotes, defaultRefutationThreshold, parseRefutationVerdict, parseReviewLens, parseWaveFindingId,
  type LensJudgement, type ReviewLens, type WaveFindingId,
} from "./review-panel";

/** What became of one attempt of a reviewer. */
export type ReviewAttemptOutcome =
  | Readonly<{ kind: "refused" }>
  | Readonly<{ kind: "accepted"; criticals: readonly string[]; advisories: number }>;

export type ReviewAttempt = Readonly<{ role: string; backend: AttemptBackend | null; outcome: ReviewAttemptOutcome }>;

/** A critical a finished panel voted on. */
export type VerifiedCritical = Readonly<{ role: string; claim: string; survived: boolean }>;

/** One run: its reviewers' attempts, and what its panels said. */
export type RunReviews = Readonly<{ attempts: readonly ReviewAttempt[]; verified: readonly VerifiedCritical[] }>;

/**
 * The outcome of a captured answer, or null when none can be told yet. An answer
 * its slot asked again for was refused, and so was a last one without a findings
 * list. A first one without a list is still open, or older than those lists.
 */
export function capturedOutcome(answer: Uint8Array, attempt: 1 | 2, retried: boolean): ReviewAttemptOutcome | null {
  if (retried) return Object.freeze({ kind: "refused" });
  const { kind, readable } = readRejectedAttemptFindings(answer);
  if (kind === "guessed") return attempt === 2 ? Object.freeze({ kind: "refused" }) : null;
  const criticals = readable.filter(({ severity }) => severity === "critical").map(({ claim }) => claim);
  return Object.freeze({ kind: "accepted", criticals: Object.freeze(criticals), advisories: readable.length - criticals.length });
}

// ─── What the panels said ─────────────────────────────────────────────────

type BriefedCritical = Readonly<{ id: WaveFindingId; role: string; claim: string }>;
type PanelBrief = Readonly<{ panel: string; lens: ReviewLens; criticals: readonly BriefedCritical[] }>;

/** One verifier request: the brief its packet held, as JSON, and the answer the run kept, if any. */
export type VerifierBallot = Readonly<{ brief: string; answer: string | null }>;

function parseBriefedCritical(raw: unknown): BriefedCritical | null {
  if (!isRecord(raw) || typeof raw.agent !== "string" || typeof raw.claim !== "string") return null;
  const id = parseWaveFindingId(raw.id);
  return id === null ? null : Object.freeze({ id, role: raw.agent, claim: raw.claim });
}

function parsePanelBrief(text: string): PanelBrief | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || !Array.isArray(raw.findings)) return null;
  const findings = raw.findings as readonly unknown[];
  const lens = parseReviewLens(raw.lens);
  const criticals = findings.flatMap((finding) => parseBriefedCritical(finding) ?? []);
  if (lens === null || criticals.length !== findings.length) return null;
  // The verifiers of one panel are given the same Findings under the same panel run.
  return Object.freeze({ panel: JSON.stringify([raw.panelRunId ?? raw.runId, criticals]), lens, criticals });
}

/** What one panel said of each critical, or nothing while a lens of it has no valid verdict. */
function panelVerdicts(verifiers: readonly Readonly<{ brief: PanelBrief; answer: string | null }>[]): readonly VerifiedCritical[] {
  const criticals = verifiers[0]?.brief.criticals ?? [];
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
  return criticals.map(({ id, role, claim }) => {
    const judgements = verdicts.flatMap(({ lens, entries }): readonly LensJudgement[] =>
      entries.filter(({ findingId }) => findingId === id).map((entry) => ({ lens, entry })));
    const { survives } = countRefutationVotes(judgements, defaultRefutationThreshold(lenses.length));
    return Object.freeze({ role, claim, survived: survives });
  });
}

/** Every critical a finished panel of the run voted on, from its verifiers' ballots in attempt order. */
export function verifiedCriticals(ballots: readonly VerifierBallot[]): readonly VerifiedCritical[] {
  const read = ballots.flatMap(({ brief, answer }) => {
    const parsed = parsePanelBrief(brief);
    return parsed === null ? [] : [{ brief: parsed, answer }];
  });
  return Object.freeze([...new Set(read.map(({ brief }) => brief.panel))]
    .flatMap((panel) => panelVerdicts(read.filter(({ brief }) => brief.panel === panel))));
}

// ─── The comparison ───────────────────────────────────────────────────────

const COUNTS = ["accepted", "refused", "criticals", "survived", "refuted", "unverified", "advisories"] as const;
export type ReviewCounts = Readonly<Record<(typeof COUNTS)[number], number>>;

/** One model's reviews, and the same per role. `model` is null for every review whose model the run does not name. */
export type ModelReviews = Readonly<{ model: string | null; counts: ReviewCounts; roles: readonly Readonly<{ role: string; counts: ReviewCounts }>[] }>;

type Tallied = Readonly<{ model: string | null; role: string; counts: ReviewCounts }>;

const NONE: ReviewCounts = Object.freeze({ accepted: 0, refused: 0, criticals: 0, survived: 0, refuted: 0, unverified: 0, advisories: 0 });
const total = (all: readonly Tallied[]): ReviewCounts => Object.freeze(all.reduce<ReviewCounts>((sum, { counts }) => ({
  accepted: sum.accepted + counts.accepted, refused: sum.refused + counts.refused, criticals: sum.criticals + counts.criticals,
  survived: sum.survived + counts.survived, refuted: sum.refuted + counts.refuted,
  unverified: sum.unverified + counts.unverified, advisories: sum.advisories + counts.advisories,
}), NONE));

const modelOf = (backend: AttemptBackend | null): string | null =>
  backend?.kind === "known" ? `${backend.model.provider}/${backend.model.model}` : null;

/** The claims of `outcome`, each once, spelled so that a reviewer's and a panel's copy of one compare equal. */
const claimsOf = (outcome: ReviewAttemptOutcome): readonly string[] =>
  outcome.kind === "accepted" ? [...new Set(outcome.criticals.map(oneLine))] : [];

function tallyRun({ attempts, verified }: RunReviews): readonly Tallied[] {
  return attempts.map(({ role, backend, outcome }) => {
    const counts = match(outcome)
      .with({ kind: "refused" }, () => ({ ...NONE, refused: 1 }))
      .with({ kind: "accepted" }, ({ advisories }) => {
        const claims = claimsOf(outcome);
        const peers = attempts.filter((other) => other.role === role && other.outcome !== outcome).flatMap((other) => claimsOf(other.outcome));
        const votes = claims.flatMap((claim) => {
          const said = verified.filter((critical) => critical.role === role && oneLine(critical.claim) === claim);
          // A refuted critical is retired, so an earlier panel's vote for it no longer stands.
          return peers.includes(claim) || said.length === 0 ? [] : [said.every(({ survived }) => survived)];
        });
        const survived = votes.filter(Boolean).length;
        return { accepted: 1, refused: 0, criticals: claims.length, survived, refuted: votes.length - survived,
          unverified: claims.length - votes.length, advisories };
      })
      .exhaustive();
    return Object.freeze({ model: modelOf(backend), role, counts });
  });
}

/** The reviews of `runs` by model: the one with most accepted reviews first, the ones of no known model last. */
export function compareReviews(runs: readonly RunReviews[]): readonly ModelReviews[] {
  const tallied = runs.flatMap(tallyRun);
  return Object.freeze([...new Set(tallied.map(({ model }) => model))].map((model): ModelReviews => {
    const own = tallied.filter((entry) => entry.model === model);
    const roles = [...new Set(own.map(({ role }) => role))].sort(compareStrings)
      .map((role) => Object.freeze({ role, counts: total(own.filter((entry) => entry.role === role)) }));
    return Object.freeze({ model, counts: total(own), roles: Object.freeze(roles) });
  }).sort((one, other) =>
    Number(one.model === null) - Number(other.model === null) || other.counts.accepted - one.counts.accepted ||
    compareStrings(one.model ?? "", other.model ?? "")));
}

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
  return [...table, "", "survived, refuted: what a refutation panel said of the criticals. unverified: no panel finished over them."].join("\n");
}
