/** `engineStubbedContracts`: which contracts have no stub but the engine's own (loom#250). */
import { describe, expect, it } from "vitest";
import { engineStubbedContracts } from "../../src/core/skeleton/graph-view";
import type { ExportBinding, SkeletonRecord } from "../../src/core/skeleton/persisted";

const binding = (path: string, contract: string) => ({ path, contract, exports: [{ name: "pay", alias: "Pay" }] }) as unknown as ExportBinding;
const skeleton = (path: string, contract: string) => ({ path, contract, language: "typescript", stale: null }) as unknown as SkeletonRecord;

describe("engineStubbedContracts", () => {
  it("names a contract only when the engine wrote every file it binds, for that contract", () => {
    expect(engineStubbedContracts({
      export_bindings: [binding("src/a.ts", "CT-1"), binding("src/b.ts", "CT-1"), binding("src/c.ts", "CT-2"), binding("src/d.ts", "CT-2"), binding("src/e.ts", "CT-3")],
      skeletons: [skeleton("src/a.ts", "CT-1"), skeleton("src/b.ts", "CT-1"), skeleton("src/c.ts", "CT-2"), skeleton("src/no-longer-bound.ts", "CT-2"), skeleton("src/e.ts", "CT-1")],
    })).toEqual(new Set(["CT-1"]));
  });

  it("names none in a graph that binds nothing, or was populated before bindings existed", () => {
    expect(engineStubbedContracts({ export_bindings: [], skeletons: [] })).toEqual(new Set());
    expect(engineStubbedContracts({})).toEqual(new Set());
  });
});
