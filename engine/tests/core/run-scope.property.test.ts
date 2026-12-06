/**
 * The Run Scope (ADR-0127, loom#323): what one engine test run observed of
 * the live attempts' declared bytes, and the pure rules that decide whether a
 * run shows the bytes an attempt claims.
 *
 * - `runScopeOf` is steady exactly when the two captures agree; a moved
 *   scope names exactly the artifacts that changed while the runner ran and
 *   holds every other one at its bytes, so the two partition the artifacts.
 * - The wire form round-trips; anything malformed reads back `unobserved`.
 * - A run shows a baseline only when every baseline artifact is shown (held
 *   still) with the baseline's bytes; one changed byte, a deleted file, a
 *   baseline artifact that moved during the run, an unobserved scope or no
 *   scope at all shows nothing. Another attempt's artifact moving does not.
 * - An attesting attempt's runs must show the whole attempt baseline; an I6
 *   red must show the implementation files at the attempt baseline or at the
 *   Task's proof baseline, file by file.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DECLARED_ARTIFACT_BASELINE,
  type ArtifactBaseline,
  type ArtifactSnapshot,
} from "../../src/core/artifact-baseline";
import { decodeRunScope, parseRunScope, runScopeWire, type RunScope } from "../../src/core/run-scope";
import {
  attemptBytesOf,
  attestedScopeDrift,
  liveAttemptScope,
  runCountsForAttempt,
  runScopeOf,
  runShowsAttemptBaseline,
  runShowsPreImplementationBytes,
} from "../../src/core/attempt-bytes";

type Baseline = ArtifactBaseline<"declared-artifact">;

const SHA = (seed: number): ArtifactSnapshot => ({ kind: "sha256", digest: seed.toString(16).padStart(64, "0") });
const MISSING: ArtifactSnapshot = { kind: "missing" };

function baseline(entries: Readonly<Record<string, ArtifactSnapshot>>): Baseline {
  const parsed = DECLARED_ARTIFACT_BASELINE.parse(
    Object.entries(entries).map(([artifact, snapshot]) => ({ artifact, snapshot })),
  );
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.value;
}

const steady = (entries: Readonly<Record<string, ArtifactSnapshot>>): RunScope => runScopeOf(baseline(entries), baseline(entries));

const pathArbitrary = fc.stringMatching(/^[a-z]{1,6}(?:\/[a-z]{1,6}){0,2}\.(?:ts|java)$/);
const snapshotArbitrary: fc.Arbitrary<ArtifactSnapshot> = fc.oneof(
  fc.constant(MISSING),
  fc.integer({ min: 1, max: 1_000_000 }).map(SHA),
);
const entriesArbitrary = fc.dictionary(pathArbitrary, snapshotArbitrary, { minKeys: 1, maxKeys: 6 });

/** A snapshot that differs from `snapshot`. */
const changed = (snapshot: ArtifactSnapshot): ArtifactSnapshot =>
  snapshot.kind === "missing" ? SHA(7) : MISSING;

describe("runScopeOf", () => {
  it("is steady over the after-run bytes exactly when the two captures agree", () => {
    fc.assert(fc.property(entriesArbitrary, (entries) => {
      const scope = runScopeOf(baseline(entries), baseline(entries));
      expect(scope.kind).toBe("steady");
      expect(runShowsAttemptBaseline(scope, baseline(entries))).toBe(true);
    }));
  });

  it("names exactly the artifacts whose bytes changed while the runner ran, and holds every other one at its bytes", () => {
    fc.assert(fc.property(entriesArbitrary, fc.integer({ min: 0, max: 5 }), (entries, pick) => {
      const keys = Object.keys(entries);
      const moved = keys[pick % keys.length]!;
      const after = { ...entries, [moved]: changed(entries[moved]!) };
      const { [moved]: _moved, ...still } = entries;
      expect(runScopeOf(baseline(entries), baseline(after))).toEqual({ kind: "moved", artifacts: [moved], held: baseline(still) });
    }));
  });

  it("reads two captures of different artifact sets as moved over every artifact only one names", () => {
    expect(runScopeOf(baseline({ "a.ts": SHA(1), "c.ts": SHA(3) }), baseline({ "b.ts": SHA(1), "c.ts": SHA(3) })))
      .toEqual({ kind: "moved", artifacts: ["a.ts", "b.ts"], held: baseline({ "c.ts": SHA(3) }) });
  });

  it("partitions the artifacts: held and moved are disjoint and together are every artifact either capture names", () => {
    fc.assert(fc.property(entriesArbitrary, entriesArbitrary, (before, after) => {
      const scope = runScopeOf(baseline(before), baseline(after));
      const named = new Set([...Object.keys(before), ...Object.keys(after)]);
      const held = scope.kind === "steady" ? scope.artifacts : scope.kind === "moved" ? scope.held : [];
      const moved: readonly string[] = scope.kind === "moved" ? scope.artifacts : [];
      expect(scope.kind).not.toBe("unobserved");
      expect(new Set([...held.map(({ artifact }) => artifact), ...moved])).toEqual(named);
      expect(held.filter(({ artifact }) => moved.includes(artifact))).toEqual([]);
      for (const entry of held) expect(before[entry.artifact]).toEqual(entry.snapshot);
    }));
  });
});

describe("the Run Scope wire form", () => {
  it("round-trips every steady and moved scope", () => {
    fc.assert(fc.property(entriesArbitrary, fc.boolean(), (entries, moved) => {
      const scope: RunScope = moved
        ? runScopeOf(baseline(entries), baseline(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, changed(v)]))))
        : steady(entries);
      expect(parseRunScope(JSON.parse(JSON.stringify(runScopeWire(scope))))).toEqual(scope);
    }));
  });

  it("round-trips an unobserved scope with its reason", () => {
    const scope: RunScope = { kind: "unobserved", reason: "the scope could not be captured: EACCES" };
    expect(parseRunScope(runScopeWire(scope))).toEqual(scope);
  });

  it("reads anything malformed as unobserved, never as steady, and the strict decode refuses it", () => {
    for (const raw of [
      null,
      "steady",
      { kind: "steady" },
      { kind: "steady", artifacts: [{ artifact: "/abs.ts", snapshot: MISSING }] },
      { kind: "steady", artifacts: [{ artifact: "a.ts", snapshot: { kind: "sha256", digest: "nope" } }] },
      { kind: "steady", artifacts: [], extra: 1 },
      { kind: "moved", artifacts: [], held: [] },
      { kind: "moved", artifacts: ["../a.ts"], held: [] },
      { kind: "moved", artifacts: ["a.ts"] },
      { kind: "moved", artifacts: ["a.ts", "a.ts"], held: [] },
      { kind: "moved", artifacts: ["a.ts"], held: [{ artifact: "a.ts", snapshot: MISSING }] },
      { kind: "unobserved", reason: "" },
      { kind: "elsewhere" },
    ]) {
      expect(parseRunScope(raw).kind).toBe("unobserved");
      expect(decodeRunScope(raw).ok).toBe(false);
    }
  });
});

describe("runShowsAttemptBaseline", () => {
  it("refuses a run whose scope differs from the baseline in any one artifact", () => {
    fc.assert(fc.property(entriesArbitrary, fc.integer({ min: 0, max: 5 }), (entries, pick) => {
      const keys = Object.keys(entries);
      const key = keys[pick % keys.length];
      const ran = steady({ ...entries, [key]: changed(entries[key]) });
      expect(runShowsAttemptBaseline(ran, baseline(entries))).toBe(false);
    }));
  });

  it("refuses a run whose scope does not hold a baseline artifact at all", () => {
    expect(runShowsAttemptBaseline(steady({ "a.ts": SHA(1) }), baseline({ "a.ts": SHA(1), "b.ts": SHA(2) }))).toBe(false);
  });

  it("admits a run whose scope also holds another attempt's artifacts", () => {
    expect(runShowsAttemptBaseline(steady({ "a.ts": SHA(1), "z.ts": SHA(9) }), baseline({ "a.ts": SHA(1) }))).toBe(true);
  });

  it("never admits a scope in which a baseline artifact moved, nor an unobserved or absent scope", () => {
    const attempt = baseline({ "a.ts": SHA(1) });
    expect(runShowsAttemptBaseline(runScopeOf(attempt, baseline({ "a.ts": SHA(2) })), attempt)).toBe(false);
    expect(runShowsAttemptBaseline({ kind: "unobserved", reason: "old receipt" }, attempt)).toBe(false);
    expect(runShowsAttemptBaseline(undefined, attempt)).toBe(false);
  });

  it("admits a run during which only another attempt's artifact moved: a parallel sibling's write voids nothing of this Task's", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1_000 }), (seed) => {
      const before = baseline({ "mine.ts": SHA(1), "sibling.ts": SHA(seed) });
      const after = baseline({ "mine.ts": SHA(1), "sibling.ts": changed(SHA(seed)) });
      const scope = runScopeOf(before, after);
      expect(scope.kind).toBe("moved");
      expect(runShowsAttemptBaseline(scope, baseline({ "mine.ts": SHA(1) }))).toBe(true);
      expect(runShowsAttemptBaseline(scope, baseline({ "sibling.ts": SHA(seed) }))).toBe(false);
    }));
  });
});

describe("attemptBytesOf", () => {
  const attempt = [{ artifact: "src/a.ts", snapshot: SHA(1) }];
  const proof = [{ artifact: "src/a.ts", snapshot: SHA(2) }];

  it("binds an attesting Task to its attempt baseline", () => {
    expect(attemptBytesOf({ implementation_attestation: true, attempt_artifact_baseline: attempt, artifact_baseline: proof }))
      .toEqual({ kind: "attesting", attempt: baseline({ "src/a.ts": SHA(1) }) });
  });

  it("binds an implementing Task to its attempt baseline and its proof baseline", () => {
    expect(attemptBytesOf({ attempt_artifact_baseline: attempt, artifact_baseline: proof }))
      .toEqual({ kind: "implementing", attempt: baseline({ "src/a.ts": SHA(1) }), proof: baseline({ "src/a.ts": SHA(2) }) });
    expect(attemptBytesOf({ attempt_artifact_baseline: attempt }))
      .toEqual({ kind: "implementing", attempt: baseline({ "src/a.ts": SHA(1) }), proof: null });
  });

  it("is unbound, with why and whether the Task attests, when the Task has no readable attempt baseline", () => {
    expect(attemptBytesOf({})).toMatchObject({ kind: "unbound", attesting: false });
    expect(attemptBytesOf({ implementation_attestation: true })).toMatchObject({ kind: "unbound", attesting: true });
    expect(attemptBytesOf({ attempt_artifact_baseline: [{ artifact: "/abs", snapshot: MISSING }] }).kind).toBe("unbound");
  });
});

describe("runCountsForAttempt", () => {
  const attempt = baseline({ "src/a.ts": SHA(1) });

  it("counts an attesting attempt's run only when it shows the whole attempt baseline", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 3 }), (seed) => {
      const ran = seed === 0 ? MISSING : SHA(seed);
      expect(runCountsForAttempt(steady({ "src/a.ts": ran }), { kind: "attesting", attempt })).toBe(seed === 1);
    }));
  });

  it("counts every run of an implementing attempt and of an unbound implementing Task, and none of an unbound attesting Task", () => {
    expect(runCountsForAttempt(undefined, { kind: "implementing", attempt, proof: null })).toBe(true);
    expect(runCountsForAttempt(undefined, { kind: "unbound", attesting: false, reason: "none" })).toBe(true);
    expect(runCountsForAttempt(steady({ "src/a.ts": SHA(1) }), { kind: "unbound", attesting: true, reason: "none" })).toBe(false);
  });
});

describe("runShowsPreImplementationBytes (the I6 red)", () => {
  const impl = ["src/a.ts", "src/b.ts"];
  const attempt = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2), "src/a.test.ts": SHA(3) });
  const proof = baseline({ "src/a.ts": SHA(11), "src/b.ts": SHA(12), "src/a.test.ts": MISSING });
  const bytes = { kind: "implementing" as const, attempt, proof };

  it("shows a red over the implementation files as the attempt began, whatever the test files hold", () => {
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(2), "src/a.test.ts": SHA(99) }), bytes, impl)).toBe(true);
  });

  it("shows a red over the implementation files as the Task first began (the I6 retry's restore)", () => {
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(11), "src/b.ts": SHA(2) }), bytes, impl)).toBe(true);
  });

  it("refuses a red after an implementation file was deleted or rewritten, even if it is restored later", () => {
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": MISSING, "src/b.ts": SHA(2) }), bytes, impl)).toBe(false);
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(50) }), bytes, impl)).toBe(false);
  });

  it("accepts a created implementation file's absence: that is the red FR-007a names", () => {
    const created = baseline({ "src/new.ts": MISSING });
    expect(runShowsPreImplementationBytes(steady({ "src/new.ts": MISSING }), { kind: "implementing", attempt: created, proof: created }, ["src/new.ts"])).toBe(true);
  });

  it("never shows a red for an unbound attempt, an implementation file that moved during the run, or no scope", () => {
    const asBegun = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) });
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) }), { kind: "unbound", attesting: false, reason: "no baseline" }, impl)).toBe(false);
    expect(runShowsPreImplementationBytes(runScopeOf(asBegun, baseline({ "src/a.ts": SHA(5), "src/b.ts": SHA(2) })), bytes, impl)).toBe(false);
    expect(runShowsPreImplementationBytes({ kind: "unobserved", reason: "old receipt" }, bytes, impl)).toBe(false);
    expect(runShowsPreImplementationBytes(undefined, bytes, impl)).toBe(false);
  });

  it("shows a red during which only a file outside the implementation moved", () => {
    const before = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2), "src/other.ts": SHA(3) });
    const after = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2), "src/other.ts": SHA(4) });
    expect(runShowsPreImplementationBytes(runScopeOf(before, after), bytes, impl)).toBe(true);
  });

  it("matches a declared implementation path written with a leading ./", () => {
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) }), bytes, ["./src/a.ts", "src/b.ts"])).toBe(true);
  });
});

describe("liveAttemptScope and attestedScopeDrift", () => {
  const tasks = [
    { id: "T1", implementation_attestation: true as const, attempt_artifact_baseline: [{ artifact: "src/a.ts", snapshot: SHA(1) }] },
    { id: "T2", attempt_artifact_baseline: [{ artifact: "src/b.ts", snapshot: SHA(2) }, { artifact: "src/a.ts", snapshot: SHA(1) }] },
    { id: "T3" },
  ];

  it("is every artifact of every attempt baseline, each once, in first-seen order", () => {
    expect(liveAttemptScope(tasks)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("names each attesting Task whose attempt baseline the run does not show, with the artifacts that differ", () => {
    expect(attestedScopeDrift(tasks, steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(5) }))).toEqual([]);
    expect(attestedScopeDrift(tasks, steady({ "src/a.ts": MISSING, "src/b.ts": SHA(2) })))
      .toEqual([{ taskId: "T1", artifacts: ["src/a.ts"] }]);
    const asBegun = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) });
    expect(attestedScopeDrift(tasks, runScopeOf(asBegun, baseline({ "src/a.ts": SHA(3), "src/b.ts": SHA(2) }))))
      .toEqual([{ taskId: "T1", artifacts: ["src/a.ts"] }]);
    expect(attestedScopeDrift(tasks, runScopeOf(asBegun, baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(3) })))).toEqual([]);
    expect(attestedScopeDrift(tasks, { kind: "unobserved", reason: "old receipt" }))
      .toEqual([{ taskId: "T1", artifacts: ["src/a.ts"] }]);
  });
});
