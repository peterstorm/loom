/**
 * The Run Scope (ADR-0127, loom#323): what one engine test run observed of
 * the live attempts' declared bytes, and the pure rules that decide whether a
 * run shows the bytes an attempt claims.
 *
 * - `runScopeOf` is steady exactly when the two captures agree; a moved
 *   scope names exactly the artifacts that changed while the runner ran and
 *   holds every other one at its bytes, so the two partition the artifacts.
 *   Only this module's constructors mint a Run Scope, so its invariants hold
 *   of every value the type admits.
 * - The wire form round-trips; anything malformed reads back `unobserved`.
 * - A run shows a baseline only when every baseline artifact is shown (held
 *   still) with the baseline's bytes; one changed byte, a deleted file, a
 *   baseline artifact that moved during the run or an unobserved scope shows
 *   nothing. Another attempt's artifact moving does not.
 * - An attesting attempt's runs must show the whole attempt baseline; an I6
 *   red must show the implementation files at the attempt baseline or at the
 *   Task's proof baseline, file by file. A baseline that cannot be read keeps
 *   why, apart from one never recorded.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DECLARED_ARTIFACT_BASELINE,
  type ArtifactBaseline,
  type ArtifactSnapshot,
} from "../../src/core/artifact-baseline";
import { decodeRunScope, parseRunScope, runScopeOf, runScopeWire, unobserved, type RunScope } from "../../src/core/run-scope";
import {
  attemptBytesOf,
  attemptScope,
  attestedScopeDrift,
  implementationBaselineDefects,
  implementationFileShownWritten,
  liveAttemptScope,
  runCountsForAttempt,
  runShowsAttemptBaseline,
  runShowsPreImplementationBytes,
  type AttemptBytes,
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
const OLD_RECEIPT = unobserved("old receipt");

const pathArbitrary = fc.stringMatching(/^[a-z]{1,6}(?:\/[a-z]{1,6}){0,2}\.(?:ts|java)$/);
const snapshotArbitrary: fc.Arbitrary<ArtifactSnapshot> = fc.oneof(
  fc.constant(MISSING),
  fc.integer({ min: 1, max: 1_000_000 }).map(SHA),
);
const entriesArbitrary = fc.dictionary(pathArbitrary, snapshotArbitrary, { minKeys: 1, maxKeys: 6 });

/** A snapshot that differs from `snapshot`. */
const changed = (snapshot: ArtifactSnapshot): ArtifactSnapshot =>
  snapshot.kind === "missing" ? SHA(7) : MISSING;

const heldOf = (scope: RunScope) => scope.kind === "steady" ? scope.artifacts : scope.kind === "moved" ? scope.held : [];
const movedOf = (scope: RunScope): readonly string[] => scope.kind === "moved" ? scope.artifacts : [];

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
      const held = heldOf(scope);
      const moved = movedOf(scope);
      expect(scope.kind).not.toBe("unobserved");
      expect(new Set([...held.map(({ artifact }) => artifact), ...moved])).toEqual(named);
      expect(held.filter(({ artifact }) => moved.includes(artifact))).toEqual([]);
      for (const entry of held) expect(before[entry.artifact]).toEqual(entry.snapshot);
    }));
  });

  it("names each artifact once, whatever the captures repeat: the invariant is the constructor's, not its callers'", () => {
    fc.assert(fc.property(entriesArbitrary, entriesArbitrary, (before, after) => {
      const twice = (entries: Readonly<Record<string, ArtifactSnapshot>>) => [...baseline(entries), ...baseline(entries)];
      const scope = runScopeOf(twice(before), twice(after));
      const held = heldOf(scope).map(({ artifact }) => artifact);
      const moved = movedOf(scope);
      expect(new Set(held).size).toBe(held.length);
      expect(new Set(moved).size).toBe(moved.length);
      expect(held.filter((artifact) => moved.includes(artifact))).toEqual([]);
      expect(scope).toEqual(runScopeOf(baseline(before), baseline(after)));
    }));
  });

  it("is minted only by this module's constructors (type-design-analyzer-1)", () => {
    // @ts-expect-error a plain literal is no Run Scope: runScopeOf, unobserved and decodeRunScope mint one
    const forged: RunScope = { kind: "steady", artifacts: [] };
    expect(forged.kind).toBe("steady");
    expect(unobserved("the attempt scope could not be captured: EACCES"))
      .toEqual({ kind: "unobserved", reason: "the attempt scope could not be captured: EACCES" });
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
    const scope = unobserved("the scope could not be captured: EACCES");
    expect(parseRunScope(runScopeWire(scope))).toEqual(scope);
  });

  it("serializes as its wire form, so a ledger line written with JSON.stringify reads back the same scope", () => {
    fc.assert(fc.property(entriesArbitrary, entriesArbitrary, (before, after) => {
      const scope = runScopeOf(baseline(before), baseline(after));
      expect(JSON.parse(JSON.stringify(scope))).toEqual(runScopeWire(scope));
    }));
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

  it("never admits a scope in which a baseline artifact moved, nor an unobserved scope", () => {
    const attempt = baseline({ "a.ts": SHA(1) });
    expect(runShowsAttemptBaseline(runScopeOf(attempt, baseline({ "a.ts": SHA(2) })), attempt)).toBe(false);
    expect(runShowsAttemptBaseline(OLD_RECEIPT, attempt)).toBe(false);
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
  const malformed = [{ artifact: "/abs", snapshot: MISSING }];

  it("binds an attesting Task to its attempt baseline", () => {
    expect(attemptBytesOf({ implementation_attestation: true, attempt_artifact_baseline: attempt, artifact_baseline: proof }))
      .toEqual({ kind: "attesting", attempt: baseline({ "src/a.ts": SHA(1) }) });
  });

  it("binds an implementing Task to its attempt baseline and its proof baseline, as recorded, absent or malformed", () => {
    expect(attemptBytesOf({ attempt_artifact_baseline: attempt, artifact_baseline: proof })).toEqual({
      kind: "implementing",
      attempt: baseline({ "src/a.ts": SHA(1) }),
      proof: { kind: "recorded", baseline: baseline({ "src/a.ts": SHA(2) }) },
    });
    expect(attemptBytesOf({ attempt_artifact_baseline: attempt }))
      .toEqual({ kind: "implementing", attempt: baseline({ "src/a.ts": SHA(1) }), proof: { kind: "absent" } });
    // A corrupt proof baseline keeps why: it is not a Task that never had one (type-design-analyzer-4).
    expect(attemptBytesOf({ attempt_artifact_baseline: attempt, artifact_baseline: malformed }))
      .toMatchObject({ kind: "implementing", proof: { kind: "malformed", reason: expect.stringContaining("artifact_baseline") } });
  });

  it("is unbound, by role, with why, when the Task has no readable attempt baseline", () => {
    expect(attemptBytesOf({})).toEqual({ kind: "implementing-unbound", attempt: { kind: "absent" } });
    expect(attemptBytesOf({ implementation_attestation: true })).toEqual({ kind: "attesting-unbound", attempt: { kind: "absent" } });
    expect(attemptBytesOf({ attempt_artifact_baseline: malformed })).toMatchObject({
      kind: "implementing-unbound",
      attempt: { kind: "malformed", reason: expect.stringContaining("attempt_artifact_baseline") },
    });
    expect(attemptBytesOf({ implementation_attestation: true, attempt_artifact_baseline: malformed }))
      .toMatchObject({ kind: "attesting-unbound", attempt: { kind: "malformed" } });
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
    expect(runCountsForAttempt(OLD_RECEIPT, { kind: "implementing", attempt, proof: { kind: "absent" } })).toBe(true);
    expect(runCountsForAttempt(OLD_RECEIPT, { kind: "implementing-unbound", attempt: { kind: "absent" } })).toBe(true);
    expect(runCountsForAttempt(steady({ "src/a.ts": SHA(1) }), { kind: "attesting-unbound", attempt: { kind: "absent" } })).toBe(false);
  });
});

describe("runShowsPreImplementationBytes (the I6 red)", () => {
  const impl = ["src/a.ts", "src/b.ts"];
  const attempt = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2), "src/a.test.ts": SHA(3) });
  const proof = baseline({ "src/a.ts": SHA(11), "src/b.ts": SHA(12), "src/a.test.ts": MISSING });
  const bytes: AttemptBytes = { kind: "implementing", attempt, proof: { kind: "recorded", baseline: proof } };

  it("shows a red over the implementation files as the attempt began, whatever the test files hold", () => {
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(2), "src/a.test.ts": SHA(99) }), bytes, impl)).toBe(true);
  });

  it("shows a red over the implementation files as the Task first began (the I6 retry's restore)", () => {
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(11), "src/b.ts": SHA(2) }), bytes, impl)).toBe(true);
  });

  it("binds a red only to the attempt baseline when the proof baseline is absent or malformed", () => {
    const restored = steady({ "src/a.ts": SHA(11), "src/b.ts": SHA(2) });
    expect(runShowsPreImplementationBytes(restored, { kind: "implementing", attempt, proof: { kind: "absent" } }, impl)).toBe(false);
    expect(runShowsPreImplementationBytes(restored, { kind: "implementing", attempt, proof: { kind: "malformed", reason: "corrupt" } }, impl))
      .toBe(false);
  });

  it("refuses a red after an implementation file was deleted or rewritten, even if it is restored later", () => {
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": MISSING, "src/b.ts": SHA(2) }), bytes, impl)).toBe(false);
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(50) }), bytes, impl)).toBe(false);
  });

  it("accepts a created implementation file's absence: that is the red FR-007a names", () => {
    const created = baseline({ "src/new.ts": MISSING });
    const createdBytes: AttemptBytes = { kind: "implementing", attempt: created, proof: { kind: "recorded", baseline: created } };
    expect(runShowsPreImplementationBytes(steady({ "src/new.ts": MISSING }), createdBytes, ["src/new.ts"])).toBe(true);
  });

  it("never shows a red for an unbound attempt, an implementation file that moved during the run, or an unobserved scope", () => {
    const asBegun = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) });
    const unbound: AttemptBytes = { kind: "implementing-unbound", attempt: { kind: "absent" } };
    expect(runShowsPreImplementationBytes(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) }), unbound, impl)).toBe(false);
    expect(runShowsPreImplementationBytes(runScopeOf(asBegun, baseline({ "src/a.ts": SHA(5), "src/b.ts": SHA(2) })), bytes, impl)).toBe(false);
    expect(runShowsPreImplementationBytes(OLD_RECEIPT, bytes, impl)).toBe(false);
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

describe("implementationFileShownWritten (loom#397: the bytes witness a write the ledger never saw)", () => {
  const impl = ["src/a.ts", "src/b.ts"];
  const attempt = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) });
  const proof = baseline({ "src/a.ts": SHA(11), "src/b.ts": SHA(12) });
  const bytes: AttemptBytes = { kind: "implementing", attempt, proof: { kind: "recorded", baseline: proof } };

  it("names the first implementation file shown at bytes neither pre-implementation baseline holds", () => {
    expect(implementationFileShownWritten(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(50) }), bytes, impl)).toBe("src/b.ts");
    expect(implementationFileShownWritten(steady({ "src/a.ts": SHA(50), "src/b.ts": SHA(60) }), bytes, impl)).toBe("src/a.ts");
  });

  it("names a deleted implementation file and a created one: each is a write", () => {
    expect(implementationFileShownWritten(steady({ "src/a.ts": MISSING, "src/b.ts": SHA(2) }), bytes, impl)).toBe("src/a.ts");
    const created = baseline({ "src/new.ts": MISSING });
    const createdBytes: AttemptBytes = { kind: "implementing", attempt: created, proof: { kind: "absent" } };
    expect(implementationFileShownWritten(steady({ "src/new.ts": SHA(5) }), createdBytes, ["src/new.ts"])).toBe("src/new.ts");
  });

  it("witnesses nothing over the attempt's bytes, nor over the proof baseline the I6 retry restores", () => {
    expect(implementationFileShownWritten(steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) }), bytes, impl)).toBeNull();
    expect(implementationFileShownWritten(steady({ "src/a.ts": SHA(11), "src/b.ts": SHA(2) }), bytes, impl)).toBeNull();
  });

  it("fails closed toward no witness: unobserved, moved during the run, unbound, or a file the baselines record no entry for", () => {
    const asBegun = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) });
    expect(implementationFileShownWritten(OLD_RECEIPT, bytes, impl)).toBeNull();
    expect(implementationFileShownWritten(runScopeOf(asBegun, baseline({ "src/a.ts": SHA(5), "src/b.ts": SHA(2) })), bytes, impl)).toBeNull();
    expect(implementationFileShownWritten(steady({ "src/a.ts": SHA(50) }), { kind: "implementing-unbound", attempt: { kind: "absent" } }, impl)).toBeNull();
    expect(implementationFileShownWritten(steady({ "src/c.ts": SHA(50) }), bytes, ["src/c.ts"])).toBeNull();
  });

  it("property: over observed bytes of a file every baseline records, a run shows exactly one of the pre-implementation bytes or a write", () => {
    fc.assert(fc.property(snapshotArbitrary, snapshotArbitrary, fc.option(snapshotArbitrary, { nil: undefined }), (ran, began, first) => {
      const file = "src/a.ts";
      const judged: AttemptBytes = {
        kind: "implementing",
        attempt: baseline({ [file]: began }),
        proof: first === undefined ? { kind: "absent" } : { kind: "recorded", baseline: baseline({ [file]: first }) },
      };
      const scope = steady({ [file]: ran });
      expect(implementationFileShownWritten(scope, judged, [file]) !== null).toBe(!runShowsPreImplementationBytes(scope, judged, [file]));
    }), { numRuns: 500 });
  });
});

describe("attemptScope: one definition of the bytes an attempt is judged on (architecture-tech-lead-2)", () => {
  const scopeTask = fc.record({
    file_list: fc.option(fc.array(pathArbitrary, { maxLength: 4 }), { nil: undefined }),
    files_modified: fc.option(fc.array(pathArbitrary, { maxLength: 4 }), { nil: undefined }),
    attempt_artifact_baseline: fc.option(
      fc.dictionary(pathArbitrary, snapshotArbitrary, { maxKeys: 4 })
        .map((entries) => Object.entries(entries).map(([artifact, snapshot]) => ({ artifact, snapshot }))),
      { nil: undefined },
    ),
  });

  it("covers every attempt-baseline artifact, every declared file and every file earlier attempts modified, each once", () => {
    fc.assert(fc.property(scopeTask, (task) => {
      const scope = attemptScope(task);
      for (const { artifact } of task.attempt_artifact_baseline ?? []) expect(scope).toContain(artifact);
      for (const path of [...(task.file_list ?? []), ...(task.files_modified ?? [])]) expect(scope).toContain(path);
      expect(new Set(scope).size).toBe(scope.length);
    }));
  });

  it("is what the Run Scope captures for every Task with an attempt baseline, and nothing for a Task without one", () => {
    fc.assert(fc.property(fc.array(scopeTask, { maxLength: 4 }), (tasks) => {
      const live = liveAttemptScope(tasks.map((task, index) => ({ id: `T${index}`, ...task })));
      const attempted = tasks.filter((task) => task.attempt_artifact_baseline !== undefined);
      expect(new Set(live)).toEqual(new Set(attempted.flatMap((task) => attemptScope(task))));
      expect(new Set(live).size).toBe(live.length);
    }));
  });
});

describe("attestedScopeDrift: why a run counts for no attesting Task", () => {
  const tasks = [
    { id: "T1", implementation_attestation: true as const, attempt_artifact_baseline: [{ artifact: "src/a.ts", snapshot: SHA(1) }] },
    { id: "T2", attempt_artifact_baseline: [{ artifact: "src/b.ts", snapshot: SHA(2) }, { artifact: "src/a.ts", snapshot: SHA(1) }] },
    { id: "T3" },
  ];

  it("captures every artifact of every attempt, each once, in first-seen order", () => {
    expect(liveAttemptScope(tasks)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("names each attesting Task whose attempt baseline the run does not show, with the artifacts that differ", () => {
    expect(attestedScopeDrift(tasks, steady({ "src/a.ts": SHA(1), "src/b.ts": SHA(5) }))).toEqual([]);
    expect(attestedScopeDrift(tasks, steady({ "src/a.ts": MISSING, "src/b.ts": SHA(2) })))
      .toEqual([{ kind: "differs", taskId: "T1", artifacts: ["src/a.ts"] }]);
    const asBegun = baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(2) });
    expect(attestedScopeDrift(tasks, runScopeOf(asBegun, baseline({ "src/a.ts": SHA(3), "src/b.ts": SHA(2) }))))
      .toEqual([{ kind: "differs", taskId: "T1", artifacts: ["src/a.ts"] }]);
    expect(attestedScopeDrift(tasks, runScopeOf(asBegun, baseline({ "src/a.ts": SHA(1), "src/b.ts": SHA(3) })))).toEqual([]);
  });

  it("names an unobserved scope's reason, never a list of differing files (silent-failure-hunter-1)", () => {
    expect(attestedScopeDrift(tasks, unobserved("the attempt scope could not be captured: EACCES")))
      .toEqual([{ kind: "unobserved", taskId: "T1", reason: "the attempt scope could not be captured: EACCES" }]);
  });

  it("reads an attesting Task with an empty baseline as unobserved under an unobserved scope, never as an empty list (code-simplifier-4)", () => {
    const empty = [{ id: "T9", implementation_attestation: true as const, attempt_artifact_baseline: [] }];
    expect(attestedScopeDrift(empty, OLD_RECEIPT)).toEqual([{ kind: "unobserved", taskId: "T9", reason: "old receipt" }]);
    expect(attestedScopeDrift(empty, steady({ "src/a.ts": SHA(1) }))).toEqual([]);
  });

  it("names an attesting Task whose attempt baseline is malformed: none of its runs can count", () => {
    const corrupt = [{ id: "T4", implementation_attestation: true as const, attempt_artifact_baseline: [{ artifact: "/abs", snapshot: MISSING }] }];
    expect(attestedScopeDrift(corrupt, steady({ "src/a.ts": SHA(1) })))
      .toEqual([{ kind: "unbound", taskId: "T4", reason: expect.stringContaining("the attempt baseline is malformed") }]);
  });

  it("says nothing of an attesting Task no attempt has begun on: it records no attempt baseline yet, and no run is its evidence", () => {
    expect(attestedScopeDrift([{ id: "T4", implementation_attestation: true as const }], steady({ "src/a.ts": SHA(1) }))).toEqual([]);
  });

  it("never names an empty list of differing files", () => {
    fc.assert(fc.property(entriesArbitrary, entriesArbitrary, (attempt, ran) => {
      const task = { id: "T1", implementation_attestation: true as const, attempt_artifact_baseline: baseline(attempt) };
      for (const drift of attestedScopeDrift([task], steady(ran))) {
        expect(drift.kind).toBe("differs");
        if (drift.kind === "differs") expect(drift.artifacts.length).toBeGreaterThan(0);
      }
    }));
  });
});

describe("implementationBaselineDefects: a corrupt baseline is named, not silently narrowed", () => {
  it("names an implementing Task whose attempt or proof baseline is malformed, and nothing for one that is absent", () => {
    const malformed = [{ artifact: "/abs", snapshot: MISSING }];
    const fine = [{ artifact: "src/a.ts", snapshot: SHA(1) }];
    expect(implementationBaselineDefects([
      { id: "T1", attempt_artifact_baseline: fine, artifact_baseline: malformed },
      { id: "T2", attempt_artifact_baseline: malformed },
      { id: "T3" },
      { id: "T4", attempt_artifact_baseline: fine },
      { id: "T5", implementation_attestation: true as const, attempt_artifact_baseline: malformed },
    ])).toEqual([
      { taskId: "T1", baseline: "proof", reason: expect.stringContaining("artifact_baseline") },
      { taskId: "T2", baseline: "attempt", reason: expect.stringContaining("attempt_artifact_baseline") },
    ]);
  });
});
