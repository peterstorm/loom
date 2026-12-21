import { canonicalStructuralEquals } from "../../src/core/orchestration-contract";
import { readPublishedStandaloneDisposition, type PreparedStandaloneDisposition, type StandaloneDispositionPublicationReader } from "../../src/core/standalone-review";
import type { FixRoundConvergenceRecord, StandalonePublicationReference } from "../../src/core/standalone-lineage-contract";
import { assessConvergence } from "../../src/core/fix-round-convergence";
import { parseGitSha } from "../../src/core/git-sha";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import type { GitSpawn } from "../../src/utils/git-execution-policy";
import { value } from "./parse-result";

type Decision = "accepted" | "deferred" | "dismissed";

/**
 * The start input a parent declares for a first Fix Round over `source`: one
 * entry per advisory origin, in order, none carrying an operator instruction.
 */
export function firstRoundDeclaration(source: StandalonePublicationReference,
  entries: readonly Readonly<{ origin: string; decision: Decision; reason: string }>[]) {
  return { source, previous: null, record: { schemaVersion: 2 as const, source, provenance: "DECLARED" as const,
    revision: { kind: "initial" as const }, round: { kind: "first" as const },
    entries: entries.map(entry => ({ ...entry, instruction: null })) } };
}

/** A first Fix Round's report reads only its own review, so Git is never asked: a call fails the test. */
export const firstRoundGit: Readonly<{ git: GitSpawn; root: string }> = Object.freeze({
  git: (args: readonly string[]) => { throw new Error(`a first Fix Round asked Git: git ${args.join(" ")}`); },
  root: "/",
});

/** In-memory publication adapter. Production uses authenticated Run registration/receipt/artifact reads. */
export function dispositionPublicationFixture(prepared: PreparedStandaloneDisposition) {
  const reference = Object.freeze({ locator: `/owned/dispositions/revision-${prepared.digest}`, runId: `revision-${prepared.digest}`, dispositionDigest: prepared.digest });
  const recordBytes = new TextEncoder().encode(JSON.stringify(prepared.record));
  const receipt = { kind: "artifact-set-published", effectId: `effect:standalone-disposition:${prepared.digest}`, runId: reference.runId,
    artifacts: [{ runId: reference.runId, slot: { kind: "fixed-artifact-slot", path: "artifacts/disposition.json" }, digest: prepared.digest, byteLength: recordBytes.length }] };
  const reader: StandaloneDispositionPublicationReader = lookup => canonicalStructuralEquals(lookup, reference)
    ? { ok: true, value: { recordBytes, receipt } } : { ok: false, error: { message: "publication missing" } };
  return { reference, recordBytes, receipt, reader, published: value(readPublishedStandaloneDisposition(prepared, reference, reader)) };
}

type Counts = Readonly<{ selfInflicted: number; earlier: number; untraceable: number }>;

/**
 * The convergence the engine records for a branch whose rounds are `rounds`,
 * oldest first: the first round raised `firstAdvisories`, and each later round
 * carries its own attribution counts. Every round reviewed the same head.
 */
export function fixRoundConvergenceFixture(rounds: NonEmpty<StandalonePublicationReference>,
  options: Readonly<{ firstAdvisories?: number; survivingCriticals?: number; later?: readonly Counts[] }> = {}): FixRoundConvergenceRecord {
  const headRevision = parseGitSha("a".repeat(40));
  if (headRevision === null) throw new Error("fixture head is not a commit name");
  const [first, ...later] = rounds;
  const survivingCriticals = options.survivingCriticals ?? 0;
  const counts = options.later ?? later.map(() => ({ selfInflicted: 0, earlier: 0, untraceable: 0 }));
  if (counts.length !== later.length) throw new Error("one attribution per later round");
  const laterRounds = later.map((round, index) => ({ round, count: counts[index] ?? { selfInflicted: 0, earlier: 0, untraceable: 0 } }));
  const attribution = (count: Counts) => [
    ...Array.from({ length: count.selfInflicted }, () => ({ kind: "self-inflicted" as const, commit: headRevision })),
    ...Array.from({ length: count.earlier }, () => ({ kind: "earlier" as const, commit: headRevision })),
    ...Array.from({ length: count.untraceable }, () => ({ kind: "untraceable" as const, cause: "no-location" as const })),
  ];
  const report = assessConvergence({
    first: { runId: first.runId, headRevision, survivingCriticals, advisories: options.firstAdvisories ?? 1 },
    later: laterRounds.map(({ round, count }) => ({ runId: round.runId, headRevision, survivingCriticals, advisories: attribution(count) })),
  });
  return Object.freeze({ rounds, report });
}
