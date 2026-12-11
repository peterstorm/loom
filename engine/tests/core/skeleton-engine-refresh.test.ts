/**
 * The engine refresh of recorded skeletons (ADR-0138): the per-record step
 * `planEngineRefresh` agrees with the INV-4 owner `presentSkeletonOf`, the
 * locked install records only what it planned from, a live Wave Gate refuses
 * it, and the report names every skeleton it wrote, adopted or held.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import {
  engineRefreshRefusal,
  installEngineRefresh,
  renderEngineRefresh,
  type EngineRefresh,
  type EngineRefreshOutcome,
} from "../../src/core/skeleton/engine-refresh";
import { presentSkeletonOf } from "../../src/core/skeleton/outcomes";
import type { SkeletonCandidate } from "../../src/core/skeleton/records";
import { planEngineRefresh, type EngineRefreshStep } from "../../src/core/skeleton/refresh-plan";
import type { PathObservation, SkeletonRecord } from "../../src/core/skeleton/types";
import type { TaskGraph } from "../../src/types";
import { graphFixture } from "../fixtures/task-lifecycle";

const OLD_ENGINE = "a".repeat(64);
const CANONICAL = "c".repeat(64);
const EDITED = "d".repeat(64);
const TYPES = "f".repeat(64);
const REVISED_TYPES = "9".repeat(64);

const record = (path: string, overrides: Partial<SkeletonRecord> = {}): SkeletonRecord => ({
  path,
  contract: "CT-8",
  language: "typescript",
  origin: "contract-stub",
  engineSha256: OLD_ENGINE,
  typesSha256: TYPES,
  stale: null,
  ...overrides,
});

const candidate = (path: string, typesSha256 = TYPES): SkeletonCandidate => ({
  skeleton: { path, language: "typescript", bytes: `// ${path}\n`, sha256: CANONICAL },
  contract: "CT-8",
  typesSha256,
});

const present = (sha256: string): PathObservation => ({ kind: "present", sha256, canonicalSha256: CANONICAL });
const ABSENT: PathObservation = { kind: "absent" };

const describeStep = (step: EngineRefreshStep): readonly [string, string] =>
  step.kind === "held" ? [`held:${step.reason}`, step.record.path] : [step.kind, step.record.path];

describe("planEngineRefresh", () => {
  it("ADR-0138: refreshes an untouched old-engine skeleton, adopts a canonical unrecorded one, keeps a current one, and holds the rest", () => {
    const records = [
      record("src/old.ts"),
      record("src/canonical-unrecorded.ts"),
      record("src/current.ts", { engineSha256: CANONICAL }),
      record("src/edited.ts"),
      record("src/gone.ts"),
      record("src/unbound.ts"),
      record("src/revised.ts"),
    ];
    const observations = new Map<string, PathObservation>([
      ["src/old.ts", present(OLD_ENGINE)],
      ["src/canonical-unrecorded.ts", present(CANONICAL)],
      ["src/current.ts", present(CANONICAL)],
      ["src/edited.ts", present(EDITED)],
      ["src/gone.ts", ABSENT],
      ["src/unbound.ts", present(OLD_ENGINE)],
      ["src/revised.ts", present(OLD_ENGINE)],
    ]);
    const candidates = [
      candidate("src/old.ts"),
      candidate("src/canonical-unrecorded.ts"),
      candidate("src/current.ts"),
      candidate("src/edited.ts"),
      candidate("src/gone.ts"),
      candidate("src/revised.ts", REVISED_TYPES),
    ];
    expect(planEngineRefresh(records, observations, candidates).map(describeStep)).toEqual([
      ["refresh", "src/old.ts"],
      ["adopt", "src/canonical-unrecorded.ts"],
      ["current", "src/current.ts"],
      ["held:modified", "src/edited.ts"],
      ["held:absent", "src/gone.ts"],
      ["held:unresolved", "src/unbound.ts"],
      ["held:types-changed", "src/revised.ts"],
    ]);
  });

  it("ADR-0138: a refresh replaces exactly the bytes it observed, and keeps the record it acts on", () => {
    const [step] = planEngineRefresh([record("src/old.ts")], new Map([["src/old.ts", present(OLD_ENGINE)]]), [candidate("src/old.ts")]);
    expect(step).toMatchObject({ kind: "refresh", expectedSha256: OLD_ENGINE, record: record("src/old.ts") });
  });

  it("ADR-0138: a modified skeleton whose binding no longer resolves is held as modified, never as unresolved", () => {
    expect(planEngineRefresh([record("src/x.ts")], new Map([["src/x.ts", present(EDITED)]]), []).map(describeStep))
      .toEqual([["held:modified", "src/x.ts"]]);
  });

  it("ADR-0138: writes over a file exactly when the INV-4 owner judges it untouched engine bytes of the same types", () => {
    const shaArb = fc.constantFrom(OLD_ENGINE, CANONICAL, EDITED);
    fc.assert(fc.property(shaArb, shaArb, fc.boolean(), fc.boolean(), (onDisk, recorded, resolved, sameTypes) => {
      const recordAt = record("src/p.ts", { engineSha256: recorded });
      const candidates = resolved ? [candidate("src/p.ts", sameTypes ? TYPES : REVISED_TYPES)] : [];
      const [step] = planEngineRefresh([recordAt], new Map([["src/p.ts", present(onDisk)]]), candidates);
      const judged = presentSkeletonOf(recordAt, onDisk, resolved ? CANONICAL : null);
      expect(step?.kind === "refresh").toBe(resolved && sameTypes && judged === "engine-bytes");
      if (judged === "touched") expect(step).toMatchObject({ kind: "held", reason: "modified" });
      expect(step?.record).toEqual(recordAt);
    }));
  });
});

const refreshed = (path: string): EngineRefreshOutcome => ({
  kind: "refreshed",
  before: record(path),
  after: record(path, { engineSha256: CANONICAL }),
});

describe("installEngineRefresh", () => {
  it("ADR-0138: installs each written record over the one it was planned from, keeping origin and sorting by path", () => {
    const current = [record("src/b.ts"), record("src/a.ts", { origin: "spawn" })];
    const install = installEngineRefresh(current, [
      refreshed("src/b.ts"),
      { kind: "re-recorded", before: record("src/a.ts", { origin: "spawn" }), after: record("src/a.ts", { origin: "spawn", engineSha256: CANONICAL }) },
      { kind: "held", record: record("src/c.ts"), reason: "modified" },
    ]);
    expect(install.records).toEqual([
      record("src/a.ts", { origin: "spawn", engineSha256: CANONICAL }),
      record("src/b.ts", { engineSha256: CANONICAL }),
    ]);
    expect(install.superseded).toEqual([]);
  });

  it("ADR-0138: never installs over a record that changed after it was observed, and names its path", () => {
    const changed = record("src/b.ts", { stale: { revision: 2 } });
    const install = installEngineRefresh([changed], [refreshed("src/b.ts")]);
    expect(install.records).toEqual([changed]);
    expect(install.installed).toEqual([]);
    expect(install.superseded).toEqual(["src/b.ts"]);
  });

  it("ADR-0138: is idempotent: installing the same outcomes again changes nothing more", () => {
    const outcomes = [refreshed("src/a.ts"), refreshed("src/b.ts")];
    const once = installEngineRefresh([record("src/a.ts"), record("src/b.ts")], outcomes);
    const twice = installEngineRefresh(once.records, outcomes);
    expect(twice.records).toEqual(once.records);
    expect(twice.installed).toEqual([]);
  });
});

const runId = (raw: string) => {
  const parsed = parseOrchestrationRunId(raw);
  if (!parsed.ok) throw new Error(`fixture: ${raw} is no run id`);
  return parsed.value;
};
const authority = (() => {
  const parsed = parseArtifactDigest("b".repeat(64));
  if (!parsed.ok) throw new Error("fixture: no digest");
  return parsed.value;
})();

/** A graph whose Wave 2 Gate run is live. */
const liveGateGraph = (): TaskGraph => ({
  ...graphFixture([]),
  active_wave_gate: {
    schemaVersion: 1,
    kind: "active-wave-gate",
    runId: runId("wave2-20261209a"),
    wave: 2,
    authorityDigest: authority,
    revision: 0,
    terminalOutcome: null,
  },
});

describe("engineRefreshRefusal", () => {
  it("ADR-0138: refuses while a Wave Gate run is live, naming the run and the way out", () => {
    expect(engineRefreshRefusal(liveGateGraph())).toMatch(/^Wave Gate run wave2-20261209a is live .*abandon it with helper orchestration abandon, run refresh-skeletons, then start a fresh Wave Gate$/);
  });

  it("ADR-0138: allows a graph with no live Wave Gate run", () => {
    expect(engineRefreshRefusal(graphFixture([]))).toBeNull();
  });
});

describe("renderEngineRefresh", () => {
  it("ADR-0138: names every skeleton written, adopted or held, every problem and note, then the tally", () => {
    const refresh: EngineRefresh = {
      outcomes: [
        refreshed("src/b.ts"),
        { kind: "current", record: record("src/c.ts") },
        { kind: "held", record: record("src/d.ts"), reason: "modified" },
      ],
      problems: [{ kind: "write-failed", path: "src/e.ts", detail: "refused (frozen)" }],
      leftovers: [],
    };
    const text = renderEngineRefresh(refresh, { records: [], installed: [], superseded: ["src/b.ts"] });
    expect(text.split("\n")).toEqual([
      "refreshed src/b.ts (CT-8): rewritten in the running engine's canonical bytes",
      "held src/d.ts (CT-8): it holds edited bytes, which the engine never writes over",
      "not recorded src/b.ts: its record changed while the refresh ran; its canonical bytes are recognized by content",
      expect.stringMatching(/^problem: .*src\/e\.ts/),
      "1 refreshed, 0 re-recorded, 1 already current, 1 held, 1 not refreshed (see the problems above).",
      "",
    ]);
  });
});
