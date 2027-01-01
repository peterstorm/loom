/**
 * Request Attempt Claim — which harness-native child, if any, answers one
 * issued request attempt, whether a further spawn of that attempt is admitted,
 * whether a child's result may be captured for it, and whether a child's claim
 * may be withdrawn (loom#258).
 *
 * An issued request attempt is spawned at most once, and only the child that
 * holds it answers it. The run directory records the child that claimed the
 * attempt (`transcripts/<slot>/attempt-<n>.spawned`, written atomically by
 * `recordHarnessCorrelator`), and every later question about the attempt is
 * judged here against what the run holds:
 *
 *  - a spawn: an unspawned or withdrawn attempt admits it; the child the
 *    attempt already records, seen again, is a re-observation; any other spawn
 *    of a live, captured or terminally rejected attempt is a duplicate and is
 *    refused, naming which of the three it met (`decideSpawnAttempt`);
 *  - a capture: only the child the attempt records answers it; any other
 *    correlated child was superseded by a re-spawn and its result answers
 *    nothing. An attempt that records no child at all predates claims, and its
 *    correlated child answers it as before (`judgeAttemptChild`);
 *  - a withdrawal: only the live holder's own claim is withdrawn, and it is
 *    kept as `withdrawn` rather than erased, so the child that withdrew stays
 *    named and a re-spawn supersedes it (`decideClaimWithdrawal`).
 *
 * Each decision is the whole policy, pure and total, so the run directory (the
 * one seam both harnesses register attempts through), the capture seam and
 * every read-only spawn gate ask the same question and cannot disagree about
 * what a duplicate is. A retry is never a duplicate: attempt 2 is issued as its
 * own request id.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import type { HarnessResultIdentity } from "./harness-capture";
import { HARNESS_LABEL, type Harness } from "./model-profiles";
import { canonicalRecord, failure, success, type DomainResult } from "./orchestration-contract/identity";
import type { AgentRequestAuthority } from "./orchestration-contract";

/**
 * The harnesses whose native child ids a run directory correlates, spelled as
 * the correlator stores them (`"claude"`, never the parent's `"claude-code"`).
 */
export type AttemptHarness = HarnessResultIdentity["harness"];

/**
 * The parent harness each native child spelling runs under: the one total
 * mapping between the child spelling (`AttemptHarness`) and the parent
 * spelling (`Harness`), so neither is ever translated by hand.
 */
export const PARENT_HARNESS: Readonly<Record<AttemptHarness, Harness>> = Object.freeze({
  pi: "pi",
  claude: "claude-code",
  agy: "agy",
});

declare const NATIVE_CHILD_ID: unique symbol;
/** A harness-native child id (a Pi roster id, a Claude `agent_id`): never empty. */
export type NativeChildId = string & { readonly [NATIVE_CHILD_ID]: true };

/** The harness-native child that spawned one issued request attempt. */
export type AttemptSpawn = Readonly<{ harness: AttemptHarness; nativeId: NativeChildId }>;

const isAttemptHarness = (raw: unknown): raw is AttemptHarness =>
  typeof raw === "string" && Object.hasOwn(PARENT_HARNESS, raw);

/** Parse an attempt's child: the one way an `AttemptSpawn` is minted. */
export function parseAttemptSpawn(harness: unknown, nativeId: unknown): DomainResult<AttemptSpawn, string> {
  if (!isAttemptHarness(harness)) return failure(`attempt child harness ${JSON.stringify(harness)} is not one of pi, claude, or agy`);
  if (typeof nativeId !== "string" || nativeId.length === 0) {
    return failure("attempt child native id must be a non-empty string");
  }
  return success(canonicalRecord({ harness, nativeId: nativeId as NativeChildId }));
}

/**
 * What a run directory holds for one issued request attempt:
 *  - `unspawned`: no child ever claimed it — it was never spawned, or its
 *    correlator predates claims;
 *  - `live`: `spawn` claimed it and stands for it;
 *  - `withdrawn`: `spawn` claimed it and then withdrew (it never received its
 *    task, or it ended with a retriable capture failure), so the attempt
 *    awaits a spawn and `spawn` is still the child a capture may come from;
 *  - `captured` / `rejected`: settled. They carry the last child that claimed
 *    the attempt when the run recorded one; an attempt settled through a route
 *    that spawns nothing (the façade's `submit`), or settled before claims
 *    existed, carries none.
 */
export type RequestAttemptState =
  | Readonly<{ kind: "unspawned" }>
  | Readonly<{ kind: "live"; spawn: AttemptSpawn }>
  | Readonly<{ kind: "withdrawn"; spawn: AttemptSpawn }>
  | Readonly<{ kind: "captured"; spawn: AttemptSpawn | null }>
  | Readonly<{ kind: "rejected"; spawn: AttemptSpawn | null; diagnostic: string }>;

/** The reason an attempt is rejected with when its child ended without a result, so that no answer was judged. */
export const CHILD_FAILED_REASON = "agent-failed";

/** Whether a rejection, whose diagnostic opens with its reason, is of a child that ended without a result. */
export const isChildFailure = (diagnostic: string): boolean => diagnostic.startsWith(`${CHILD_FAILED_REASON}: `);

/** Why a spawn of an attempt is refused: the state it met, which no further spawn may take. */
export type DuplicateSpawn = Extract<RequestAttemptState, Readonly<{ kind: "live" | "captured" | "rejected" }>>;

/** The request an attempt belongs to, as every operator-facing text names it. */
export type AttemptSubject = Pick<AgentRequestAuthority, "requestId" | "attempt">;

/**
 * The decision for one spawn of one attempt:
 *  - `admit`: the attempt awaits a spawn, so this spawn is its child (a writer
 *    claims it; a read-only gate lets it through);
 *  - `re-observed`: the same child the attempt already records, seen again;
 *  - `refused`: a second spawn, named by what it met, with its operator text.
 */
export type SpawnAttemptDecision =
  | Readonly<{ kind: "admit" }>
  | Readonly<{ kind: "re-observed" }>
  | Readonly<{ kind: "refused"; duplicate: DuplicateSpawn; message: string }>;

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

/** The child an attempt records, or null when it records none. */
export const recordedChild = (state: RequestAttemptState): AttemptSpawn | null =>
  state.kind === "unspawned" ? null : state.spawn;

const ADMIT: SpawnAttemptDecision = canonicalRecord({ kind: "admit" as const });
const RE_OBSERVED: SpawnAttemptDecision = canonicalRecord({ kind: "re-observed" as const });

/**
 * Whether `observation` may spawn `request`'s attempt, which `state`
 * describes. Total: every state and observation has exactly one answer, and
 * the answer depends on the observed child only through its identity, so
 * re-deciding the same spawn after its claim lands is `re-observed`, never a
 * second `admit`.
 */
export function decideSpawnAttempt(
  request: AttemptSubject,
  state: RequestAttemptState,
  observation: SpawnObservation,
): SpawnAttemptDecision {
  if (state.kind === "unspawned" || state.kind === "withdrawn") return ADMIT;
  if (observation.kind === "observed" && state.spawn !== null && sameSpawn(state.spawn, observation.spawn)) return RE_OBSERVED;
  return canonicalRecord({ kind: "refused" as const, duplicate: state, message: describeDuplicateSpawn(request, state) });
}

/** The operator-facing name of one attempt child: its parent harness and native id. */
export const describeAttemptChild = (spawn: AttemptSpawn): string =>
  `${HARNESS_LABEL[PARENT_HARNESS[spawn.harness]]} child ${spawn.nativeId}`;

const describeHolder = (holder: AttemptSpawn | null): string =>
  holder === null ? "no recorded child" : describeAttemptChild(holder);

/** What is said of a rejected attempt 2: it stays final, and only an operator gives a review's slot a fresh one. */
export const ATTEMPT_TWO_IS_FINAL =
  "attempt 2 is terminal; no further issuance is permitted in this slot. `orchestration restart` gives an exhausted review slot a fresh one";

/**
 * The operator-facing refusal of one duplicate spawn: the request, its
 * attempt, the state it met and the child that holds it. Each state names its
 * own way forward, because each has a different one: wait for the live child,
 * nothing to do for a captured one, and a retry is a NEW request id.
 */
export function describeDuplicateSpawn(request: AttemptSubject, duplicate: DuplicateSpawn): string {
  const subject = `issued request ${request.requestId} attempt ${request.attempt}`;
  return match(duplicate)
    .with({ kind: "live" }, ({ spawn }) =>
      `duplicate spawn refused: ${subject} already has a live attempt (${describeHolder(spawn)}); ` +
      "wait for that child to finish — a request is spawned once")
    .with({ kind: "captured" }, ({ spawn }) =>
      `duplicate spawn refused: ${subject} is already captured (${describeHolder(spawn)}); ` +
      "its result is recorded and resume will not ask for it again")
    .with({ kind: "rejected" }, ({ spawn, diagnostic }) =>
      `duplicate spawn refused: ${subject} is terminally rejected (${describeHolder(spawn)}: ${diagnostic}); ` +
      (request.attempt === 1
        ? "resume issues attempt 2 as a new request id"
        : ATTEMPT_TWO_IS_FINAL))
    .exhaustive();
}

/**
 * Whether a correlated child's result answers the attempt `state` describes:
 *  - `holder`: the attempt records this child (live, withdrawn, captured or
 *    rejected), so its result is judged as the attempt's;
 *  - `pre-claim`: the attempt records no child. Every correlator written since
 *    claims exist claimed the attempt first, and a claim is never erased (a
 *    withdrawal keeps it as `withdrawn`), so a correlated child of such an
 *    attempt was recorded before claims existed. It answers as it always did;
 *  - `superseded`: the attempt records another child — a re-spawn claimed it
 *    after this child withdrew — so this child's result answers nothing.
 */
export type AttemptChildStanding =
  | Readonly<{ kind: "holder" }>
  | Readonly<{ kind: "pre-claim" }>
  | Readonly<{ kind: "superseded"; state: Exclude<RequestAttemptState, Readonly<{ kind: "unspawned" }>>; holder: AttemptSpawn }>;

/** Judge whether `child` answers the attempt `state` describes (see `AttemptChildStanding`). Total. */
export function judgeAttemptChild(state: RequestAttemptState, child: AttemptSpawn): AttemptChildStanding {
  if (state.kind === "unspawned" || state.spawn === null) return canonicalRecord({ kind: "pre-claim" as const });
  return sameSpawn(state.spawn, child)
    ? canonicalRecord({ kind: "holder" as const })
    : canonicalRecord({ kind: "superseded" as const, state, holder: state.spawn });
}

/** The operator-facing refusal of a superseded child's result. */
export function describeSupersededChild(
  request: AttemptSubject,
  child: AttemptSpawn,
  standing: Extract<AttemptChildStanding, Readonly<{ kind: "superseded" }>>,
): string {
  return `${describeAttemptChild(child)} no longer answers issued request ${request.requestId} attempt ${request.attempt}: ` +
    `the attempt is ${standing.state.kind} under ${describeAttemptChild(standing.holder)}, which claimed it after this child ` +
    "withdrew; a superseded child's result is never captured";
}

/**
 * What withdrawing `child`'s claim on an attempt does:
 *  - `withdraw`: `child` is the live holder; its claim becomes `withdrawn`;
 *  - `already-open`: nothing to withdraw and nothing withheld — the attempt
 *    holds no live claim (never claimed, predating claims, or already
 *    withdrawn), so a spawn is admitted as it stands;
 *  - `settled`: the attempt is captured or rejected; its claim stays as the
 *    record of the child that settled it, and no spawn is wanted;
 *  - `held-by-other`: another child holds the live attempt, and no child
 *    releases another's claim.
 */
export type ClaimWithdrawal =
  | Readonly<{ kind: "withdraw" }>
  | Readonly<{ kind: "already-open" }>
  | Readonly<{ kind: "settled" }>
  | Readonly<{ kind: "held-by-other"; holder: AttemptSpawn }>;

/** Decide what withdrawing `child`'s claim does to the attempt `state` describes. Total. */
export function decideClaimWithdrawal(state: RequestAttemptState, child: AttemptSpawn): ClaimWithdrawal {
  return match(state)
    .with({ kind: "unspawned" }, { kind: "withdrawn" }, () => canonicalRecord({ kind: "already-open" as const }))
    .with({ kind: "captured" }, { kind: "rejected" }, () => canonicalRecord({ kind: "settled" as const }))
    .with({ kind: "live" }, ({ spawn }) => sameSpawn(spawn, child)
      ? canonicalRecord({ kind: "withdraw" as const })
      : canonicalRecord({ kind: "held-by-other" as const, holder: spawn }))
    .exhaustive();
}
