/** The shell of a plan edit's collection question (ADR-0175): what it asks, and that it asks nothing it does not owe. */
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NOTHING_ASKED } from "../../../src/core/test-collection";
import { observePlanEditCollection } from "../../../src/handlers/helpers/plan-edit-collection";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { collectingAllBut, engineRunGraph } from "../../fixtures/test-collection";

const root = canonicalTempDir("loom-plan-edit-collection-");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const STATE = join(root, ".claude", "state", "active_task_graph.json");
mkdirSync(dirname(STATE), { recursive: true });

describe("observePlanEditCollection", () => {
  const before = engineRunGraph(["src/a.ts"]);
  const after = engineRunGraph(["src/a.ts", "src/a.test.ts"]);

  it("asks the runner about the test files the edit answers for", async () => {
    const { probe, asked } = collectingAllBut("src/a.test.ts");
    expect(await observePlanEditCollection(STATE, before, after, probe))
      .toEqual({ kind: "observed", asked: ["src/a.test.ts"], uncollected: ["src/a.test.ts"] });
    expect(asked).toEqual([["src/a.test.ts"]]);
  });

  it.each([["a refused preview", null], ["an edit that adds no test", before]])("observes an empty question for %s, without asking", async (_, written) => {
    const { probe, asked } = collectingAllBut();
    expect(await observePlanEditCollection(STATE, before, written, probe)).toBe(NOTHING_ASKED);
    expect(asked).toEqual([]);
  });
});
