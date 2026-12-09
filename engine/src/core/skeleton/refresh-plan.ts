/**
 * The one plan of what the engine writes over a contract's existing skeletons
 * (AD-9, AD-10; an INV-4 sibling): which canonical skeleton is created,
 * adopted as it is, or refreshed from the engine bytes it replaces, and which
 * recorded skeleton was modified and is left stale. Every judgment of a
 * present file is `presentSkeletonOf`'s (INV-4 owner); this module only maps
 * it to an action. Pure.
 *
 * Three planners iterate differently over the same decision:
 * - `planCandidateRefresh` (the contract Task's stop): one action per
 *   canonical skeleton, in candidate order. A missing file is created; a file
 *   anyone else wrote is left alone, unrecorded.
 * - `planRecordRefresh` (the Contract Revision): one action per skeleton
 *   record, in record order. A deleted file needs nothing (the next registration
 *   regenerates it); a modified one is flagged stale; an untouched one whose
 *   binding no longer resolves has no canonical bytes and is left as it is.
 * - `planEngineRefresh` (`helper orchestration refresh-skeletons`, ADR-0138):
 *   one step per skeleton record, in record order, bringing an untouched
 *   skeleton to the running engine's canonical bytes for the types it was
 *   written from. It never flags anything stale and never follows a types
 *   change: that is the contract stop's, the revision's or registration's.
 *
 * Paths are matched by `samePlanPath` everywhere, the observations included:
 * an observation keyed `./src/a.ts` is the observation of `src/a.ts`.
 */

import { normalizePlanPath, samePlanPath } from "../plan-path-match";
import { ABSENT, presentSkeletonOf } from "./outcomes";
import type { SkeletonCandidate } from "./records";
import type { PathObservation, SkeletonRecord } from "./types";

/** Write `candidate`'s bytes where nothing is. */
export type CreateAction = Readonly<{ kind: "create"; candidate: SkeletonCandidate }>;
/** The file already holds `candidate`'s canonical bytes: record it, write nothing. */
export type AdoptAction = Readonly<{ kind: "adopt"; candidate: SkeletonCandidate }>;
/** Replace the engine bytes digesting to `expectedSha256` with `candidate`'s. */
export type RefreshAction = Readonly<{ kind: "refresh"; candidate: SkeletonCandidate; expectedSha256: string }>;
/** The recorded skeleton was modified: keep its bytes, flag its record stale. */
export type StaleAction = Readonly<{ kind: "stale"; record: SkeletonRecord }>;

/** What the contract stop does at one canonical skeleton. */
export type CandidateRefreshAction = CreateAction | AdoptAction | RefreshAction;
/** What a Contract Revision does to one recorded skeleton. */
export type RecordRefreshAction = AdoptAction | RefreshAction | StaleAction;

/** What was observed at a path, looked up by normalized path; absent when nothing was. */
type ObservationAt = (path: string) => PathObservation;

/** The lookup over `observations` that agrees with `samePlanPath`. */
function observationAt(observations: ReadonlyMap<string, PathObservation>): ObservationAt {
  const byPath = new Map([...observations].map(([path, observation]) => [normalizePlanPath(path), observation] as const));
  return (path) => byPath.get(normalizePlanPath(path)) ?? ABSENT;
}

/** The write an untouched present file needs, or `null` for one anyone else wrote. */
function untouchedAction(
  record: SkeletonRecord | undefined,
  sha256: string,
  candidate: SkeletonCandidate,
): AdoptAction | RefreshAction | null {
  const present = presentSkeletonOf(record, sha256, candidate.skeleton.sha256);
  if (present === "touched") return null;
  return present === "canonical" ? { kind: "adopt", candidate } : { kind: "refresh", candidate, expectedSha256: sha256 };
}

/**
 * The action each canonical skeleton needs, in candidate order, given what is
 * on disk and the canonical skeletons of the contract's current types.
 */
export function planCandidateRefresh(
  records: readonly SkeletonRecord[],
  observations: ReadonlyMap<string, PathObservation>,
  candidates: readonly SkeletonCandidate[],
): readonly CandidateRefreshAction[] {
  const observed = observationAt(observations);
  return Object.freeze(candidates.flatMap((candidate): readonly CandidateRefreshAction[] => {
    const observation = observed(candidate.skeleton.path);
    if (observation.kind === "absent") return [{ kind: "create", candidate }];
    const record = records.find((recorded) => samePlanPath(recorded.path, candidate.skeleton.path));
    const action = untouchedAction(record, observation.sha256, candidate);
    return action === null ? [] : [action];
  }));
}

/**
 * The action each skeleton record needs, in record order, given what is on
 * disk and the canonical skeletons of the contract's current types.
 */
export function planRecordRefresh(
  records: readonly SkeletonRecord[],
  observations: ReadonlyMap<string, PathObservation>,
  candidates: readonly SkeletonCandidate[],
): readonly RecordRefreshAction[] {
  const observed = observationAt(observations);
  return Object.freeze(records.flatMap((record): readonly RecordRefreshAction[] => {
    const observation = observed(record.path);
    if (observation.kind === "absent") return [];
    const candidate = candidates.find(({ skeleton }) => samePlanPath(skeleton.path, record.path));
    if (candidate === undefined) {
      return presentSkeletonOf(record, observation.sha256, null) === "touched" ? [{ kind: "stale", record }] : [];
    }
    const action = untouchedAction(record, observation.sha256, candidate);
    return [action ?? { kind: "stale", record }];
  }));
}

/** Why an engine refresh leaves a recorded skeleton as it is. */
export type EngineRefreshHold =
  /** The file is gone; the next registration regenerates it. */
  | "absent"
  /** Someone else's bytes: never written over. */
  | "modified"
  /** Its binding has no canonical skeleton under the types file as it is now. */
  | "unresolved"
  /** Engine bytes, but the types file changed since they were written: the contract stop, a revision or registration follows that change. */
  | "types-changed";

/** What an engine refresh does at one recorded skeleton; every step names the record it acts on. */
export type EngineRefreshStep =
  /** The engine bytes the record names are not the running engine's: replace them. */
  | (RefreshAction & Readonly<{ record: SkeletonRecord }>)
  /** The file already holds the canonical bytes its record does not name: record them, write nothing. */
  | (AdoptAction & Readonly<{ record: SkeletonRecord }>)
  /** File and record already agree with the running engine. */
  | Readonly<{ kind: "current"; record: SkeletonRecord }>
  | Readonly<{ kind: "held"; record: SkeletonRecord; reason: EngineRefreshHold }>;

/**
 * The step each skeleton record needs, in record order, to bring every
 * untouched skeleton to the bytes the running engine generates from the
 * types it was written from (ADR-0138): the migration a change of canonical
 * layout needs. A file is judged by `presentSkeletonOf` (INV-4) alone, so an
 * edited skeleton is never touched.
 */
export function planEngineRefresh(
  records: readonly SkeletonRecord[],
  observations: ReadonlyMap<string, PathObservation>,
  candidates: readonly SkeletonCandidate[],
): readonly EngineRefreshStep[] {
  const observed = observationAt(observations);
  return Object.freeze(records.map((record): EngineRefreshStep => {
    const held = (reason: EngineRefreshHold): EngineRefreshStep => ({ kind: "held", record, reason });
    const observation = observed(record.path);
    if (observation.kind === "absent") return held("absent");
    const candidate = candidates.find(({ skeleton }) => samePlanPath(skeleton.path, record.path));
    if (candidate === undefined) return held(presentSkeletonOf(record, observation.sha256, null) === "touched" ? "modified" : "unresolved");
    const present = presentSkeletonOf(record, observation.sha256, candidate.skeleton.sha256);
    if (present === "touched") return held("modified");
    if (present === "canonical") {
      return record.engineSha256 === candidate.skeleton.sha256 && record.typesSha256 === candidate.typesSha256
        ? { kind: "current", record }
        : { kind: "adopt", candidate, record };
    }
    return record.typesSha256 === candidate.typesSha256
      ? { kind: "refresh", candidate, expectedSha256: observation.sha256, record }
      : held("types-changed");
  }));
}
