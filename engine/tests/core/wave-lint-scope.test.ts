import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DECLARED_ARTIFACT_BASELINE,
  snapshotEquals,
  type ArtifactBaseline,
  type ArtifactSnapshot,
} from "../../src/core/artifact-baseline";
import { parseReviewPath } from "../../src/core/review-packet";
import {
  taskWriteVerdicts,
  waveLintScope,
  type TaskWaveWrites,
  type WaveLintScope,
} from "../../src/core/wave-lint-scope";

type DeclaredBaseline = ArtifactBaseline<"declared-artifact">;
type Entry = readonly [path: string, snapshot: ArtifactSnapshot];

const MISSING: ArtifactSnapshot = Object.freeze({ kind: "missing" });
const sha = (digest: string): ArtifactSnapshot => Object.freeze({ kind: "sha256", digest });
const A = sha("a".repeat(64));
const B = sha("b".repeat(64));

/** A declared-artifact baseline built through the scheme's own entry point. */
function baseline(entries: readonly Entry[]): DeclaredBaseline {
  const built = DECLARED_ARTIFACT_BASELINE.fromEntries(entries.map(([path, snapshot]) => {
    const artifact = parseReviewPath(path);
    if (!artifact.ok) throw new Error(artifact.errors.join("; "));
    return { artifact: artifact.value, snapshot };
  }));
  if (!built.ok) throw new Error(built.errors.join("; "));
  return built.value;
}

type TaskSpec = Readonly<{ current: readonly Entry[]; population?: readonly Entry[]; atStart?: readonly Entry[] }>;

const task = ({ current, population, atStart }: TaskSpec): TaskWaveWrites => Object.freeze({
  current: baseline(current),
  population: population === undefined ? undefined : baseline(population),
  atStart: atStart === undefined ? undefined : baseline(atStart),
});

/** One Task's write of one path with the given baselines. */
const wrote = (path: string, current: ArtifactSnapshot, population?: ArtifactSnapshot, atStart?: ArtifactSnapshot): TaskWaveWrites =>
  task({
    current: [[path, current]],
    population: population === undefined ? undefined : [[path, population]],
    atStart: atStart === undefined ? undefined : [[path, atStart]],
  });

const verdictOf = (writes: TaskWaveWrites) => taskWriteVerdicts(writes).map(({ verdict }) => verdict);

describe("taskWriteVerdicts", () => {
  it("is unbaselined when the Task recorded no baseline for the path", () => {
    expect(verdictOf(wrote("src/a.ts", A))).toEqual(["unbaselined"]);
  });

  it("is unchanged when the current bytes equal every recorded baseline", () => {
    expect(verdictOf(wrote("src/a.ts", A, A))).toEqual(["unchanged"]);
    expect(verdictOf(wrote("src/a.ts", A, undefined, A))).toEqual(["unchanged"]);
    expect(verdictOf(wrote("src/a.ts", A, A, A))).toEqual(["unchanged"]);
  });

  it("is changed when the current bytes differ from any recorded baseline", () => {
    expect(verdictOf(wrote("src/a.ts", B, A))).toEqual(["changed"]);
    expect(verdictOf(wrote("src/a.ts", B, undefined, A))).toEqual(["changed"]);
    expect(verdictOf(wrote("src/a.ts", A, A, B))).toEqual(["changed"]);
    expect(verdictOf(wrote("src/a.ts", A, B, A))).toEqual(["changed"]);
  });

  it("is changed for a file the Wave created: absent at baseline, present now", () => {
    expect(verdictOf(wrote("src/new.ts", A, undefined, MISSING))).toEqual(["changed"]);
  });

  it("is changed for a file the Wave deleted, and unchanged for one still absent", () => {
    expect(verdictOf(wrote("src/gone.ts", MISSING, A))).toEqual(["changed"]);
    expect(verdictOf(wrote("src/never.ts", MISSING, MISSING))).toEqual(["unchanged"]);
  });

  it("counts only the population entry for exactly the written path", () => {
    const writes = task({ current: [["src/a.ts", A]], population: [["src/other.ts", A], ["src/a", A]] });
    expect(verdictOf(writes)).toEqual(["unbaselined"]);
  });

  it("judges each written path on its own baselines, in the Task's order", () => {
    const writes = task({
      current: [["src/z.ts", A], ["src/a.ts", B], ["src/m.ts", A]],
      population: [["src/z.ts", A], ["src/a.ts", A]],
    });
    expect(taskWriteVerdicts(writes)).toEqual([
      { path: "src/z.ts", verdict: "unchanged" },
      { path: "src/a.ts", verdict: "changed" },
      { path: "src/m.ts", verdict: "unbaselined" },
    ]);
  });
});

describe("waveLintScope", () => {
  it("drops a path restored byte-for-byte to its baseline (the rescoped-file case) and reports it", () => {
    expect(waveLintScope([wrote("src/Restored.java", A, undefined, A), wrote("src/Edited.java", B, undefined, A)]))
      .toEqual({ linted: ["src/Edited.java"], dropped: ["src/Restored.java"] });
  });

  it("keeps a path with no baseline: no evidence the Wave left it untouched", () => {
    expect(waveLintScope([wrote("src/a.ts", A)])).toEqual({ linted: ["src/a.ts"], dropped: [] });
  });

  it("keeps a path several Tasks wrote when any one of them changed it or holds no baseline", () => {
    expect(waveLintScope([wrote("src/shared.ts", B, B), wrote("src/shared.ts", B, A)]).linted).toEqual(["src/shared.ts"]);
    expect(waveLintScope([wrote("src/shared.ts", A, A), wrote("src/shared.ts", A)]).linted).toEqual(["src/shared.ts"]);
  });

  it("drops a path several Tasks wrote only when every one of them proves it unchanged", () => {
    expect(waveLintScope([wrote("src/shared.ts", A, A), wrote("src/shared.ts", A, undefined, A)]))
      .toEqual({ linted: [], dropped: ["src/shared.ts"] });
  });

  it("is empty for a Wave that wrote nothing", () => {
    expect(waveLintScope([])).toEqual({ linted: [], dropped: [] });
    expect(waveLintScope([task({ current: [] })])).toEqual({ linted: [], dropped: [] });
  });
});

// --- properties ---

const PATHS = ["src/a.ts", "src/b.ts", "src/c/d.ts", "test/E.java", "docs"] as const;
const path = fc.constantFrom(...PATHS);
const snapshot: fc.Arbitrary<ArtifactSnapshot> = fc.oneof(
  fc.constant(MISSING),
  fc.constantFrom("a", "b", "c").map((digit) => sha(digit.repeat(64))),
);
const entries: fc.Arbitrary<readonly Entry[]> = fc.uniqueArray(fc.tuple(path, snapshot), {
  selector: ([entryPath]) => entryPath,
  maxLength: PATHS.length,
});
const taskSpec: fc.Arbitrary<TaskSpec> = fc.record({
  current: entries,
  population: fc.option(entries, { nil: undefined }),
  atStart: fc.option(entries, { nil: undefined }),
});
const taskWrites: fc.Arbitrary<TaskWaveWrites> = taskSpec.map(task);
const wave = fc.array(taskWrites, { maxLength: 8 });

const writtenPaths = (tasks: readonly TaskWaveWrites[]): Set<string> =>
  new Set(tasks.flatMap(({ current }) => current.map(({ artifact }) => artifact)));
const snapshotAt = (recorded: DeclaredBaseline | undefined, at: string): ArtifactSnapshot | undefined =>
  recorded?.find(({ artifact }) => artifact === at)?.snapshot;

/** The drop rule stated directly over the inputs: every Task that wrote the
 *  path holds at least one baseline for it, and the current bytes equal every one. */
function provenUnchanged(tasks: readonly TaskWaveWrites[], at: string): boolean {
  return tasks.every((writes) => {
    const now = snapshotAt(writes.current, at);
    if (now === undefined) return true;
    const recorded = [snapshotAt(writes.population, at), snapshotAt(writes.atStart, at)]
      .filter((snapshot) => snapshot !== undefined);
    return recorded.length > 0 && recorded.every((snapshot) => snapshotEquals(snapshot, now));
  });
}

const sortedDistinct = (paths: readonly string[]): boolean =>
  new Set(paths).size === paths.length && paths.every((entry, index) => index === 0 || paths[index - 1] < entry);

const asSets = (scope: WaveLintScope) => ({ linted: new Set<string>(scope.linted), dropped: new Set<string>(scope.dropped) });

describe("waveLintScope properties", () => {
  it("partitions exactly the written paths into linted and dropped, each sorted and distinct", () => {
    fc.assert(fc.property(wave, (tasks) => {
      const scope = waveLintScope(tasks);
      expect(sortedDistinct(scope.linted)).toBe(true);
      expect(sortedDistinct(scope.dropped)).toBe(true);
      expect(scope.linted.some((entry) => scope.dropped.includes(entry))).toBe(false);
      expect(new Set([...scope.linted, ...scope.dropped])).toEqual(writtenPaths(tasks));
    }));
  });

  it("never drops a path a Task changed or wrote without a baseline (fail closed)", () => {
    fc.assert(fc.property(wave, (tasks) => {
      const { linted } = asSets(waveLintScope(tasks));
      for (const writes of tasks) {
        for (const { path: written, verdict } of taskWriteVerdicts(writes)) {
          if (verdict !== "unchanged") expect(linted.has(written)).toBe(true);
        }
      }
    }));
  });

  it("drops a path exactly when every write of it has at least one baseline and its current bytes equal every one of them", () => {
    fc.assert(fc.property(wave, (tasks) => {
      const { dropped } = asSets(waveLintScope(tasks));
      for (const written of writtenPaths(tasks)) expect(dropped.has(written)).toBe(provenUnchanged(tasks, written));
    }));
  });

  it("does not depend on the order the Tasks arrive in", () => {
    fc.assert(fc.property(wave, fc.func(fc.integer()), (tasks, rank) => {
      const shuffled = [...tasks].sort((left, right) => rank(left) - rank(right));
      expect(waveLintScope(shuffled)).toEqual(waveLintScope(tasks));
    }));
  });

  it("is monotone: another Task never unlints a path, and its changed or unbaselined writes are always linted", () => {
    fc.assert(fc.property(wave, taskWrites, (tasks, extra) => {
      const before = waveLintScope(tasks);
      const after = asSets(waveLintScope([...tasks, extra]));
      for (const entry of before.linted) expect(after.linted.has(entry)).toBe(true);
      for (const { path: written, verdict } of taskWriteVerdicts(extra)) {
        if (verdict !== "unchanged") expect(after.linted.has(written)).toBe(true);
      }
    }));
  });

  it("ignores a population or start_sha entry for a path the Task did not write", () => {
    fc.assert(fc.property(wave, taskSpec, entries, entries, (others, spec, extraPopulation, extraAtStart) => {
      const written = new Set(spec.current.map(([entryPath]) => entryPath));
      const unwritten = (extra: readonly Entry[], recorded: readonly Entry[] | undefined): readonly Entry[] => {
        const held = new Set((recorded ?? []).map(([entryPath]) => entryPath));
        return [...(recorded ?? []), ...extra.filter(([entryPath]) => !written.has(entryPath) && !held.has(entryPath))];
      };
      const widened = task({
        current: spec.current,
        population: unwritten(extraPopulation, spec.population),
        atStart: unwritten(extraAtStart, spec.atStart),
      });
      // An absent baseline and one with no entry for a written path are the same (no) evidence.
      const absentAsEmpty = task({ current: spec.current, population: spec.population ?? [], atStart: spec.atStart ?? [] });
      expect(waveLintScope([...others, widened])).toEqual(waveLintScope([...others, task(spec)]));
      expect(waveLintScope([...others, absentAsEmpty])).toEqual(waveLintScope([...others, task(spec)]));
    }));
  });

  it("counts the population and start_sha baselines alike: swapping them changes nothing", () => {
    fc.assert(fc.property(wave, taskSpec, (others, spec) => {
      const swapped = task({ current: spec.current, population: spec.atStart, atStart: spec.population });
      expect(waveLintScope([...others, swapped])).toEqual(waveLintScope([...others, task(spec)]));
    }));
  });

  it("lints every path a Task with neither baseline wrote", () => {
    fc.assert(fc.property(wave, entries, (others, current) => {
      const { linted } = asSets(waveLintScope([...others, task({ current })]));
      for (const [written] of current) expect(linted.has(written)).toBe(true);
    }));
  });
});
