/** `engineStubbedContracts`: which contracts have no stub but the engine's own (loom#250). */
import { describe, expect, it } from "vitest";
import { engineStubbedContracts } from "../../src/core/skeleton/graph-view";
import type { SkeletonRecord } from "../../src/core/skeleton/persisted";
import { digest } from "../fixtures/acceptance-fixtures";
import { binding as bindingOf } from "../fixtures/skeleton-builders";

const binding = (path: string, contract: string) => bindingOf(path, contract, ["pay", "PayFn"]);
const skeleton = (path: string, contract: string, stale: SkeletonRecord["stale"] = null): SkeletonRecord =>
  ({ path, contract, language: "typescript", origin: "contract-stub", engineSha256: digest("a"), typesSha256: digest("b"), stale });

describe("engineStubbedContracts", () => {
  it("names a contract only when the engine wrote every file it binds, for that contract", () => {
    expect(engineStubbedContracts({
      export_bindings: [binding("src/a.ts", "CT-1"), binding("src/b.ts", "CT-1"), binding("src/c.ts", "CT-2"), binding("src/d.ts", "CT-2"), binding("src/e.ts", "CT-3")],
      skeletons: [skeleton("src/a.ts", "CT-1"), skeleton("src/b.ts", "CT-1"), skeleton("src/c.ts", "CT-2"), skeleton("src/no-longer-bound.ts", "CT-2"), skeleton("src/e.ts", "CT-1")],
    })).toEqual(new Set(["CT-1"]));
  });

  it("leaves out a contract one of whose files was found modified at a Contract Revision", () => {
    expect(engineStubbedContracts({ export_bindings: [binding("src/a.ts", "CT-1")], skeletons: [skeleton("src/a.ts", "CT-1", { revision: 1 })] })).toEqual(new Set());
  });

  it("names none in a graph that binds nothing, or was populated before bindings existed", () => {
    expect(engineStubbedContracts({ export_bindings: [], skeletons: [] })).toEqual(new Set());
    expect(engineStubbedContracts({})).toEqual(new Set());
  });
});
