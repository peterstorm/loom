import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ArtifactSnapshot } from "../../src/core/artifact-baseline";
import { waveLintScope, waveWriteVerdict, type WaveWrite } from "../../src/core/wave-lint-scope";

const MISSING: ArtifactSnapshot = Object.freeze({ kind: "missing" });
const sha = (digest: string): ArtifactSnapshot => Object.freeze({ kind: "sha256", digest });
const A = sha("a".repeat(64));
const B = sha("b".repeat(64));

const write = (path: string, current: ArtifactSnapshot, ...baselines: ArtifactSnapshot[]): WaveWrite =>
  Object.freeze({ path, current, baselines: Object.freeze(baselines) });

describe("waveWriteVerdict", () => {
  it("is unbaselined when the Task recorded no baseline for the path", () => {
    expect(waveWriteVerdict(write("src/a.ts", A))).toBe("unbaselined");
  });

  it("is unchanged when the current bytes equal every recorded baseline", () => {
    expect(waveWriteVerdict(write("src/a.ts", A, A))).toBe("unchanged");
    expect(waveWriteVerdict(write("src/a.ts", A, A, A))).toBe("unchanged");
  });

  it("is changed when the current bytes differ from any recorded baseline", () => {
    expect(waveWriteVerdict(write("src/a.ts", B, A))).toBe("changed");
    expect(waveWriteVerdict(write("src/a.ts", A, A, B))).toBe("changed");
  });

  it("is changed for a file the Wave created: absent at baseline, present now", () => {
    expect(waveWriteVerdict(write("src/new.ts", A, MISSING))).toBe("changed");
  });

  it("is changed for a file the Wave deleted, and unchanged for one still absent", () => {
    expect(waveWriteVerdict(write("src/gone.ts", MISSING, A))).toBe("changed");
    expect(waveWriteVerdict(write("src/never.ts", MISSING, MISSING))).toBe("unchanged");
  });
});

describe("waveLintScope", () => {
  it("drops a path restored byte-for-byte to its baseline (the rescoped-file case)", () => {
    expect(waveLintScope([write("src/Restored.java", A, A), write("src/Edited.java", B, A)]))
      .toEqual(["src/Edited.java"]);
  });

  it("keeps a path with no baseline: no evidence the Wave left it untouched", () => {
    expect(waveLintScope([write("src/a.ts", A)])).toEqual(["src/a.ts"]);
  });

  it("keeps a path several Tasks wrote when any one of them changed it", () => {
    expect(waveLintScope([write("src/shared.ts", B, B), write("src/shared.ts", B, A)])).toEqual(["src/shared.ts"]);
    expect(waveLintScope([write("src/shared.ts", A, A), write("src/shared.ts", A)])).toEqual(["src/shared.ts"]);
  });

  it("drops a path several Tasks wrote only when every one of them proves it unchanged", () => {
    expect(waveLintScope([write("src/shared.ts", A, A), write("src/shared.ts", A, A)])).toEqual([]);
  });

  it("is empty for a Wave that wrote nothing", () => {
    expect(waveLintScope([])).toEqual([]);
  });
});

// --- properties ---

const path = fc.constantFrom("src/a.ts", "src/b.ts", "src/c/d.ts", "test/E.java", "docs");
const snapshot: fc.Arbitrary<ArtifactSnapshot> = fc.oneof(
  fc.constant(MISSING),
  fc.constantFrom("a", "b", "c").map((digit) => sha(digit.repeat(64))),
);
const waveWrite: fc.Arbitrary<WaveWrite> = fc.record({
  path,
  current: snapshot,
  baselines: fc.array(snapshot, { maxLength: 3 }),
});
const waveWrites = fc.array(waveWrite, { maxLength: 12 });

describe("waveLintScope properties", () => {
  it("never lints a path no Task wrote, and returns each path once, sorted", () => {
    fc.assert(fc.property(waveWrites, (writes) => {
      const scope = waveLintScope(writes);
      const written = new Set(writes.map((entry) => entry.path));
      expect(scope.every((entry) => written.has(entry))).toBe(true);
      expect(new Set(scope).size).toBe(scope.length);
      expect([...scope].sort()).toEqual(scope);
    }));
  });

  it("never drops a path a Task changed or wrote without a baseline (fail closed)", () => {
    fc.assert(fc.property(waveWrites, (writes) => {
      const scope = new Set(waveLintScope(writes));
      for (const entry of writes) {
        if (waveWriteVerdict(entry) !== "unchanged") expect(scope.has(entry.path)).toBe(true);
      }
    }));
  });

  it("drops a path exactly when its current bytes equal some baseline in every write of it", () => {
    fc.assert(fc.property(waveWrites, (writes) => {
      const scope = new Set(waveLintScope(writes));
      for (const entry of writes) {
        const provenUnchanged = writes
          .filter((other) => other.path === entry.path)
          .every((other) => other.baselines.length > 0 &&
            other.baselines.every((baseline) => JSON.stringify(baseline) === JSON.stringify(other.current)));
        expect(scope.has(entry.path)).toBe(!provenUnchanged);
      }
    }));
  });

  it("does not depend on the order the Tasks' writes arrive in", () => {
    fc.assert(fc.property(waveWrites, fc.func(fc.integer()), (writes, rank) => {
      const shuffled = [...writes].sort((left, right) => rank(left) - rank(right));
      expect(waveLintScope(shuffled)).toEqual(waveLintScope(writes));
    }));
  });

  it("is monotone: another write never unlints a path, and a changed or unbaselined write is always linted", () => {
    fc.assert(fc.property(waveWrites, waveWrite, (writes, extra) => {
      const before = new Set(waveLintScope(writes));
      const after = new Set(waveLintScope([...writes, extra]));
      for (const entry of before) expect(after.has(entry)).toBe(true);
      if (waveWriteVerdict(extra) !== "unchanged") expect(after.has(extra.path)).toBe(true);
    }));
  });
});
