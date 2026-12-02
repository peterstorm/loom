/**
 * Request Attempt Claim — which harness-native child, if any, answers one
 * issued request attempt, and whether a further spawn of that attempt is
 * admitted (loom#258).
 *
 * An issued request attempt is spawned at most once. The run directory records
 * the first child that spawns it (`transcripts/<slot>/attempt-<n>.spawned`,
 * written atomically by `recordHarnessCorrelator`), and every later spawn of the
 * same `LOOM_REQUEST_ID` is judged here against what the run holds:
 *
 *  - an unspawned attempt admits its first spawn;
 *  - the same child seen again (a Claude SubagentStop then its PostToolUse, a
 *    replayed correlator write) is a re-observation and changes nothing;
 *  - any OTHER spawn of a live, captured or terminally rejected attempt is a
 *    duplicate and is refused, naming which of the three it met.
 *
 * The decision is the whole policy, pure and total, so the run directory (the
 * one seam both harnesses register attempts through) and every read-only spawn
 * gate ask the same question and cannot disagree about what a duplicate is. A
 * retry is never a duplicate: attempt 2 is issued as its own request id.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import { canonicalRecord } from "./orchestration-contract";
import type { RequestId } from "./orchestration-contract";

/** The harnesses whose native child ids a run directory correlates. */
export type AttemptHarness = "pi" | "claude";

/** The harness-native child that spawned one issued request attempt. */
export type AttemptSpawn = Readonly<{ harness: AttemptHarness; nativeId: string }>;

/**
 * What a run directory holds for one issued request attempt. A captured or
 * rejected attempt carries the child that spawned it when the run recorded
 * one; an attempt settled through a route that spawns nothing (the façade's
 * `submit`), or settled before claims existed, carries none.
 */
export type RequestAttemptState =
  | Readonly<{ kind: "unspawned" }>
  | Readonly<{ kind: "live"; spawn: AttemptSpawn }>
  | Readonly<{ kind: "captured"; spawn: AttemptSpawn | null }>
  | Readonly<{ kind: "rejected"; spawn: AttemptSpawn | null; diagnostic: string }>;

/** Why a spawn of an attempt is refused: the state it met. */
export type DuplicateSpawn =
  | Readonly<{ kind: "live"; holder: AttemptSpawn }>
  | Readonly<{ kind: "captured"; holder: AttemptSpawn | null }>
  | Readonly<{ kind: "rejected"; holder: AttemptSpawn | null; diagnostic: string }>;

/**
 * The decision for one spawn of one attempt:
 *  - `admit`: the attempt is unspawned, so this spawn is its first (a writer
 *    claims it; a read-only gate lets it through);
 *  - `re-observed`: the same child the attempt already records, seen again;
 *  - `refused`: a second spawn, named by what it met.
 */
export type SpawnAttemptDecision =
  | Readonly<{ kind: "admit" }>
  | Readonly<{ kind: "re-observed" }>
  | Readonly<{ kind: "refused"; duplicate: DuplicateSpawn }>;

/**
 * A spawn as a gate sees it: `observed` when the harness has already named its
 * child (a correlator write), `prospective` when it has not yet (a PreToolUse
 * gate, a marker expansion). A prospective spawn is never a re-observation: no
 * child exists for it to be.
 */
export type SpawnObservation =
  | Readonly<{ kind: "observed"; spawn: AttemptSpawn }>
  | Readonly<{ kind: "prospective" }>;

export const PROSPECTIVE_SPAWN: SpawnObservation = canonicalRecord({ kind: "prospective" as const });

export const observedSpawn = (spawn: AttemptSpawn): SpawnObservation =>
  canonicalRecord({ kind: "observed" as const, spawn: canonicalRecord({ harness: spawn.harness, nativeId: spawn.nativeId }) });

export const sameSpawn = (left: AttemptSpawn, right: AttemptSpawn): boolean =>
  left.harness === right.harness && left.nativeId === right.nativeId;

const ADMIT: SpawnAttemptDecision = canonicalRecord({ kind: "admit" as const });
const RE_OBSERVED: SpawnAttemptDecision = canonicalRecord({ kind: "re-observed" as const });
const refused = (duplicate: DuplicateSpawn): SpawnAttemptDecision => canonicalRecord({ kind: "refused" as const, duplicate });

/** The child an attempt already records, or null when it records none. */
const holderOf = (state: RequestAttemptState): AttemptSpawn | null =>
  match(state)
    .with({ kind: "unspawned" }, () => null)
    .with({ kind: "live" }, ({ spawn }) => spawn)
    .with({ kind: "captured" }, ({ spawn }) => spawn)
    .with({ kind: "rejected" }, ({ spawn }) => spawn)
    .exhaustive();

/** The duplicate a spawn of a spawned or settled attempt is. */
const duplicateOf = (state: Exclude<RequestAttemptState, { kind: "unspawned" }>): DuplicateSpawn =>
  match(state)
    .with({ kind: "live" }, ({ spawn }) => canonicalRecord({ kind: "live" as const, holder: spawn }))
    .with({ kind: "captured" }, ({ spawn }) => canonicalRecord({ kind: "captured" as const, holder: spawn }))
    .with({ kind: "rejected" }, ({ spawn, diagnostic }) =>
      canonicalRecord({ kind: "rejected" as const, holder: spawn, diagnostic }))
    .exhaustive();

/**
 * Whether `observation` may spawn the attempt `state` describes. Total: every
 * state and observation has exactly one answer, and the answer depends on the
 * observed child only through its identity, so re-deciding the same spawn
 * after its claim lands is `re-observed`, never a second `admit`.
 */
export function decideSpawnAttempt(state: RequestAttemptState, observation: SpawnObservation): SpawnAttemptDecision {
  if (state.kind === "unspawned") return ADMIT;
  const holder = holderOf(state);
  if (observation.kind === "observed" && holder !== null && sameSpawn(holder, observation.spawn)) return RE_OBSERVED;
  return refused(duplicateOf(state));
}

const describeHolder = (holder: AttemptSpawn | null): string =>
  holder === null ? "no recorded child" : `${holder.harness === "pi" ? "Pi" : "Claude Code"} child ${holder.nativeId}`;

/**
 * The operator-facing refusal of one duplicate spawn: the request, its
 * attempt, the state it met and the child that holds it. Each state names its
 * own way forward, because each has a different one: wait for the live child,
 * nothing to do for a captured one, and a retry is a NEW request id.
 */
export function describeDuplicateSpawn(
  request: Readonly<{ requestId: RequestId; attempt: 1 | 2 }>,
  duplicate: DuplicateSpawn,
): string {
  const subject = `issued request ${request.requestId} attempt ${request.attempt}`;
  return match(duplicate)
    .with({ kind: "live" }, ({ holder }) =>
      `duplicate spawn refused: ${subject} already has a live attempt (${describeHolder(holder)}); ` +
      "wait for that child to finish — a request is spawned once")
    .with({ kind: "captured" }, ({ holder }) =>
      `duplicate spawn refused: ${subject} is already captured (${describeHolder(holder)}); ` +
      "its result is recorded and resume will not ask for it again")
    .with({ kind: "rejected" }, ({ holder, diagnostic }) =>
      `duplicate spawn refused: ${subject} is terminally rejected (${describeHolder(holder)}: ${diagnostic}); ` +
      (request.attempt === 1
        ? "resume issues attempt 2 as a new request id"
        : "attempt 2 is terminal; no further issuance is permitted"))
    .exhaustive();
}
