/**
 * The orchestration façade the architecture guide lists is the helper's own
 * table: every operation `ORCHESTRATION_OPERATIONS` declares, once, every
 * program `start` accepts, and no retired name left behind. The engine
 * internals guide links to that one list instead of keeping a second copy that
 * drifts.
 */
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describeMarkdownError, fencesOf, markdown, scanMarkdown, sectionOf, tablesOf, type MarkdownSource } from "../../src/linter/markdown";
import { ORCHESTRATION_OPERATIONS, ORCHESTRATION_START_PROGRAMS } from "../../src/handlers/helpers/orchestration-operations";
import { orFail } from "../support/or-fail";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

const readSection = (path: string, heading: string): MarkdownSource =>
  orFail(sectionOf(markdown(path, readFileSync(join(repoRoot, path), "utf8")), heading), describeMarkdownError);

/** The unindented, non-empty lines of the one `text` fence in `source`. */
const entryLines = (source: MarkdownSource): readonly string[] => {
  const bodies = orFail(fencesOf(source, "text"), describeMarkdownError).map(({ body }) => body);
  expect(bodies).toHaveLength(1);
  return bodies
    .join("\n")
    .split("\n")
    .filter((line) => line.length > 0 && !/^\s/.test(line))
    .map((line) => line.trim());
};

/** The operation names the façade section's `text` fence lists. */
const operationsOf = (facade: MarkdownSource): readonly string[] =>
  entryLines(facade)
    .map((line) => line.split(/\s+/)[0] ?? "")
    .filter((token) => /^[a-z][a-z-]+$/.test(token));

/** The program names the façade section's `start` line lists. */
const listedStartProgramsOf = (facade: MarkdownSource): readonly string[] => {
  const line = entryLines(facade).find((entry) => entry.startsWith("start "));
  if (line === undefined) throw new Error("the façade fence has no start line");
  const programs = /^start <([^>]+)>(?:\s+#.*)?$/.exec(line)?.[1];
  if (programs === undefined) throw new Error(`the façade fence's start line names no program list: ${line}`);
  return programs.split("|");
};

/** The orchestration operation names `text` mentions as whole tokens. */
const operationNamesIn = (text: string): readonly string[] =>
  Object.keys(ORCHESTRATION_OPERATIONS).filter((operation) => new RegExp(`(?<![\\w-])${operation}(?![\\w-])`).test(text));

it("lists every operation the orchestration table declares, once", () => {
  const listed = operationsOf(readSection("docs/architecture.md", "One façade"));
  expect([...listed].sort()).toEqual(Object.keys(ORCHESTRATION_OPERATIONS).sort());
});

it("lists every program the start operation accepts, once", () => {
  const listed = listedStartProgramsOf(readSection("docs/architecture.md", "One façade"));
  expect([...listed].sort()).toEqual([...ORCHESTRATION_START_PROGRAMS].sort());
});

it("keeps one canonical list, linked from the engine internals guide", () => {
  const internals = readSection("docs/engine-internals.md", "5.1 The façade");
  const scanned = orFail(scanMarkdown(internals), describeMarkdownError);
  const tables = orFail(tablesOf(internals), describeMarkdownError);
  expect(scanned.prose.map(({ text }) => text).join("\n")).toContain("](architecture.md#one-façade)");
  const units: readonly { where: string; text: string }[] = [
    ...scanned.prose.map(({ line, text }) => ({ where: `prose line ${line}`, text })),
    ...scanned.fences.map(({ line, body }) => ({ where: `fence at line ${line}`, text: body })),
    ...tables.map(({ line, columns, rows }) => ({
      where: `table at line ${line}`,
      text: [columns.join(" "), ...rows.map((row) => Object.values(row.cells).join(" "))].join("\n"),
    })),
  ];
  for (const { where, text } of units) {
    const named = operationNamesIn(text);
    expect(named.length, `${where} names more than one orchestration operation: ${named.join(", ")}`).toBeLessThanOrEqual(1);
  }
});
