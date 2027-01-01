/**
 * The orchestration façade the architecture guide lists is the helper's own
 * table: every operation `ORCHESTRATION_OPERATIONS` declares, once, and every
 * program `start` accepts, in order. The engine internals guide links to that
 * one list instead of keeping a second one: in its façade section, no fence,
 * table or bullet list names more than one orchestration operation, and none
 * names a retired one.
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

/** The operation names the façade section's `text` fence lists, comments excepted. */
const operationsOf = (facade: MarkdownSource): readonly string[] =>
  entryLines(facade)
    .filter((line) => !line.startsWith("#"))
    .map((line) => line.split(/\s+/)[0] ?? "");

/** The program names the façade section's `start` line lists. */
const listedStartProgramsOf = (facade: MarkdownSource): readonly string[] => {
  const line = entryLines(facade).find((entry) => entry.startsWith("start "));
  if (line === undefined) throw new Error("the façade fence has no start line");
  const programs = /^start <([^>]+)>(?:\s+#.*)?$/.exec(line)?.[1];
  if (programs === undefined) throw new Error(`the façade fence's start line names no program list: ${line}`);
  return programs.split("|");
};

/** The operation name the guide once listed and the façade later retired. */
const RETIRED_OPERATION_NAMES = ["complete"] as const;

/** Whether `text` names `name` as a whole token. */
const mentions = (text: string, name: string): boolean =>
  new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(text);

/** The orchestration operation names `text` mentions. */
const operationNamesIn = (text: string): readonly string[] =>
  Object.keys(ORCHESTRATION_OPERATIONS).filter((operation) => mentions(text, operation));

/**
 * Bullet lists as one unit each: a bulleted line starts one, an indented
 * continuation line or a single blank line between bullets keeps it open, and
 * any other text line closes it. A wrapped or loose list is therefore judged
 * as one list, never as one unit per line.
 */
const bulletListsOf = (prose: readonly { line: number; text: string }[]): readonly { where: string; text: string }[] => {
  const runs: { first: number; lastLine: number; lines: string[] }[] = [];
  let open: { first: number; lastLine: number; lines: string[] } | undefined;
  for (const { line, text } of prose) {
    const isBullet = /^\s*(?:[-*+]|\d+[.)])\s+/.test(text);
    if (isBullet && open !== undefined && line - open.lastLine <= 2) {
      open.lines.push(text);
      open.lastLine = line;
    } else if (isBullet) {
      open = { first: line, lastLine: line, lines: [text] };
      runs.push(open);
    } else if (/^\s*$/.test(text)) {
      // A blank line keeps the list open; the next bullet's line gap tells a loose list from a new one.
    } else if (open !== undefined && line - open.lastLine <= 2 && /^\s+\S/.test(text)) {
      open.lines.push(text);
      open.lastLine = line;
    } else {
      open = undefined;
    }
  }
  return runs.map(({ first, lines }) => ({ where: `bullet list at line ${first}`, text: lines.join("\n") }));
};

it("lists every operation the orchestration table declares, once", () => {
  const listed = operationsOf(readSection("docs/architecture.md", "One façade"));
  expect([...listed].sort()).toEqual(Object.keys(ORCHESTRATION_OPERATIONS).sort());
});

it("lists every program the start operation accepts, once and in order", () => {
  const listed = listedStartProgramsOf(readSection("docs/architecture.md", "One façade"));
  expect(listed).toEqual([...ORCHESTRATION_START_PROGRAMS]);
});

it("keeps malformed fence entries so a stray name is reported", () => {
  const fence = markdown("fixture.md", "```text\nstatus\nadd_task # typo\n# complete\n```");
  expect(operationsOf(fence)).toEqual(["status", "add_task"]);
});

it("judges a wrapped or loose bullet list as one unit", () => {
  const [list, ...more] = bulletListsOf([
    { line: 1, text: "- `status` and" },
    { line: 2, text: "  `brief`" },
    { line: 3, text: "" },
    { line: 4, text: "- `inspect`" },
  ]);
  expect(more).toEqual([]);
  expect([...operationNamesIn(list?.text ?? "")].sort()).toEqual(["brief", "inspect", "status"]);
});

it("judges a multi-paragraph loose bullet list as one unit", () => {
  const [list, ...more] = bulletListsOf([
    { line: 1, text: "- `status`" },
    { line: 2, text: "" },
    { line: 3, text: "  `brief`" },
    { line: 4, text: "" },
    { line: 5, text: "- `inspect`" },
  ]);
  expect(more).toEqual([]);
  expect([...operationNamesIn(list?.text ?? "")].sort()).toEqual(["brief", "inspect", "status"]);
});

it("keeps one canonical list, linked from the engine internals guide", () => {
  const internals = readSection("docs/engine-internals.md", "5.1 The façade");
  const scanned = orFail(scanMarkdown(internals), describeMarkdownError);
  const tables = orFail(tablesOf(internals), describeMarkdownError);
  expect(scanned.prose.map(({ text }) => text).join("\n")).toContain("](architecture.md#one-façade)");
  const units: readonly { where: string; text: string }[] = [
    ...bulletListsOf(scanned.prose),
    ...scanned.fences.map(({ line, body }) => ({ where: `fence at line ${line}`, text: body })),
    ...tables.map(({ line, columns, rows }) => ({
      where: `table at line ${line}`,
      text: [columns.join(" "), ...rows.map((row) => Object.values(row.cells).join(" "))].join("\n"),
    })),
  ];
  for (const { where, text } of units) {
    const named = operationNamesIn(text);
    expect(named.length, `${where} names more than one orchestration operation: ${named.join(", ")}`).toBeLessThanOrEqual(1);
    const retired = RETIRED_OPERATION_NAMES.filter((name) => mentions(text, name));
    expect(retired, `${where} names a retired orchestration operation: ${retired.join(", ")}`).toEqual([]);
  }
});
