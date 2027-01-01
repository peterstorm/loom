/**
 * The orchestration façade the architecture guide lists is the helper's own
 * table: every operation `ORCHESTRATION_OPERATIONS` declares, once, and no
 * retired name left behind. The engine internals guide links to that one list
 * instead of keeping a second copy that drifts.
 */
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCHESTRATION_OPERATIONS } from "../../src/handlers/helpers/orchestration-operations";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string): string => readFileSync(join(repoRoot, path), "utf8");

/** The body of `heading` in `document`, up to the next heading of its level or higher. */
const sectionOf = (document: string, heading: RegExp): string =>
  document.split(heading)[1]?.split(/^#{1,3} /m)[0] ?? "";

const facade = sectionOf(read("docs/architecture.md"), /^### One façade$/m);
const listed = (facade.match(/```text\n([\s\S]*?)```/) ?? ["", ""])[1]
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.length > 0)
  .map((line) => line.split(/\s+/)[0]);

it("lists every operation the orchestration table declares, once", () => {
  expect([...new Set(listed)].sort()).toEqual(Object.keys(ORCHESTRATION_OPERATIONS).sort());
  expect(listed).toHaveLength(new Set(listed).size);
});

it("keeps one canonical list, linked from the engine internals guide", () => {
  const internals = sectionOf(read("docs/engine-internals.md"), /^### 5\.1 The façade$/m);
  expect(internals).toContain("[Architecture → One façade](architecture.md#one-façade)");
  expect(internals).not.toContain("```text");
});
