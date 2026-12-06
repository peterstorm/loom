/**
 * The Run Scope (ADR-0127, loom#323): what one engine test run observed of
 * the bytes every live Implementation Attempt is judged on.
 *
 * A test run is evidence about the bytes it ran over, and nothing else. Before
 * this, a run's TestRun fact said only what the runner reported, so an Agent
 * could rewrite a scope file, run the tests over bytes it put there, and
 * restore the file `cmp`-identical: no drift, no write the ledger could see,
 * and an engine-recorded run over code that never existed. `helper run-tests`
 * therefore snapshots every live attempt's scope just before the runner
 * starts and just after it exits, both under the runner lock, and its receipt
 * carries the result:
 *
 * - `steady`: the two snapshots agree, and the run ran over these bytes;
 * - `moved`: the named artifacts changed while the runner ran, so the run
 *   shows no bytes for them; it still shows the bytes of every artifact that
 *   held still (`held`). A parallel sibling's write to its own file during
 *   this run therefore voids nothing of this Task's;
 * - `unobserved`: the scope could not be captured, or a ledger line's field
 *   could not be read back, with why. It shows no bytes at all.
 *
 * How a Run Scope is made from the two captures (`runScopeOf`) and what an
 * attempt requires a run to show are `attempt-bytes.ts`'s. This module is the
 * fact, its wire form and what it shows, and it stays free of Node, by type
 * import too: the evidence ledger's TestRun carries it, inside the Guarded
 * Skill Machine's closure. Every snapshot in a Run Scope is a
 * `declared-artifact` one, since `runScopeOf` takes only that scheme's
 * baselines. Pure.
 */

import { match } from "ts-pattern";
import { parseArtifactSnapshot, snapshotEquals, type ArtifactSnapshot } from "./artifact-snapshot";
import { hasExactKeys, isRecord } from "./plain-record";
import { normalizePlanPath } from "./plan-path-match";
import { parseReviewPath, type ReviewPath } from "./review-path";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";

/** One artifact's bytes as a run showed them. */
export type RunScopeEntry = Readonly<{ artifact: ReviewPath; snapshot: ArtifactSnapshot }>;

/**
 * What one engine run observed of the live attempts' scope bytes. Each entry
 * list names an artifact once, and a moved scope's `held` names none it lists
 * as moved: `runScopeOf` and `decodeRunScope` are its only constructors.
 */
export type RunScope =
  | Readonly<{ kind: "steady"; artifacts: readonly RunScopeEntry[] }>
  | Readonly<{ kind: "moved"; artifacts: NonEmpty<ReviewPath>; held: readonly RunScopeEntry[] }>
  | Readonly<{ kind: "unobserved"; reason: string }>;

const unobserved = (reason: string): RunScope => Object.freeze({ kind: "unobserved", reason });

/** The entry `entries` holds for a declared path, if any. */
export const entryFor = <Entry extends RunScopeEntry>(entries: readonly Entry[] | null, artifact: string): Entry | undefined => {
  const wanted = normalizePlanPath(artifact);
  return entries?.find((entry) => entry.artifact === wanted);
};

/** The bytes the run shows: every artifact of a steady scope, the held ones of a moved scope, none otherwise. */
export function shownBytes(scope: RunScope | undefined): readonly RunScopeEntry[] | null {
  if (scope === undefined || scope.kind === "unobserved") return null;
  return scope.kind === "steady" ? scope.artifacts : scope.held;
}

/** Whether `shown` holds `entry`'s artifact with `entry`'s bytes. */
export const shows = (shown: readonly RunScopeEntry[], entry: RunScopeEntry): boolean => {
  const ran = entryFor(shown, entry.artifact);
  return ran !== undefined && snapshotEquals(ran.snapshot, entry.snapshot);
};

const entriesWire = (entries: readonly RunScopeEntry[]): unknown =>
  entries.map(({ artifact, snapshot }) => ({ artifact, snapshot }));

/** The scope's wire form, as a receipt and a ledger line carry it. */
export function runScopeWire(scope: RunScope): unknown {
  return match(scope)
    .with({ kind: "steady" }, ({ artifacts }) => ({ kind: "steady", artifacts: entriesWire(artifacts) }))
    .with({ kind: "moved" }, ({ artifacts, held }) => ({ kind: "moved", artifacts: [...artifacts], held: entriesWire(held) }))
    .with({ kind: "unobserved" }, ({ reason }) => ({ kind: "unobserved", reason }))
    .exhaustive();
}

/** A strict decode: the scope, or why the wire holds none. */
export type RunScopeDecode = Readonly<{ ok: true; value: RunScope }> | Readonly<{ ok: false; error: string }>;

const decoded = (value: RunScope): RunScopeDecode => Object.freeze({ ok: true, value });
const refused = (error: string): RunScopeDecode => Object.freeze({ ok: false, error });

/** Wire entries, each a canonical path and a well-formed snapshot, no path twice; or why not. */
function decodeEntries(raw: unknown, label: string): Readonly<{ ok: true; entries: readonly RunScopeEntry[] }> | Readonly<{ ok: false; error: string }> {
  if (!Array.isArray(raw)) return { ok: false, error: `${label} must be an array` };
  const entries: RunScopeEntry[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const at = `${label}[${index}]`;
    if (!isRecord(entry) || !hasExactKeys(entry, ["artifact", "snapshot"])) return { ok: false, error: `${at} must be {artifact, snapshot}` };
    const artifact = parseReviewPath(entry.artifact, `${at}.artifact`);
    if (!artifact.ok) return { ok: false, error: artifact.errors.join("; ") };
    const snapshot = parseArtifactSnapshot(entry.snapshot, `${at}.snapshot`);
    if (!snapshot.ok) return { ok: false, error: snapshot.errors.join("; ") };
    if (entryFor(entries, artifact.value) !== undefined) return { ok: false, error: `${at}.artifact duplicates ${JSON.stringify(artifact.value)}` };
    entries.push(Object.freeze({ artifact: artifact.value, snapshot: snapshot.value }));
  }
  return { ok: true, entries: Object.freeze(entries) };
}

/**
 * A wire Run Scope, re-minted strictly: exact keys, canonical repository
 * paths, one well-formed snapshot per artifact, or why not. A receipt is
 * refused whole on a refusal here.
 */
export function decodeRunScope(raw: unknown): RunScopeDecode {
  if (!isRecord(raw)) return refused("the run scope is not an object");
  if (raw.kind === "steady" && hasExactKeys(raw, ["kind", "artifacts"])) {
    const artifacts = decodeEntries(raw.artifacts, "run scope");
    return artifacts.ok
      ? decoded(Object.freeze({ kind: "steady", artifacts: artifacts.entries }))
      : refused(`the run scope is malformed: ${artifacts.error}`);
  }
  if (raw.kind === "moved" && hasExactKeys(raw, ["kind", "artifacts", "held"]) && Array.isArray(raw.artifacts)) {
    const paths = (raw.artifacts as readonly unknown[]).map((path) => parseReviewPath(path, "run scope artifact"));
    const valid = paths.flatMap((path) => (path.ok ? [path.value] : []));
    const moved = nonEmpty([...new Set(valid)]);
    if (moved === null || valid.length !== paths.length || moved.length !== valid.length) {
      return refused("a moved run scope must name one or more distinct canonical repository paths");
    }
    const held = decodeEntries(raw.held, "run scope held");
    if (!held.ok) return refused(`the run scope is malformed: ${held.error}`);
    const movedPaths = new Set<string>(moved);
    if (held.entries.some(({ artifact }) => movedPaths.has(artifact))) {
      return refused("a moved run scope may not hold an artifact it names as moved");
    }
    return decoded(Object.freeze({ kind: "moved", artifacts: Object.freeze(moved), held: held.entries }));
  }
  if (raw.kind === "unobserved" && hasExactKeys(raw, ["kind", "reason"]) && typeof raw.reason === "string" && raw.reason.trim() !== "") {
    return decoded(unobserved(raw.reason));
  }
  return refused("the run scope has an unknown shape");
}

/**
 * A ledger line's Run Scope: what `decodeRunScope` re-mints, and anything it
 * refuses read back as `unobserved` with why, never as steady, so a damaged
 * field can never show bytes.
 */
export function parseRunScope(raw: unknown): RunScope {
  const scope = decodeRunScope(raw);
  return scope.ok ? scope.value : unobserved(scope.error);
}
