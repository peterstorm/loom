/**
 * Every module docs/feature-guard-map.md lists in its appendices has a file.
 *
 * One direction only: a new module owes the map nothing, a renamed or deleted
 * one may not stay listed. Checked are names with an extension and names with a
 * hyphen; a bare word (`lock`, `loader`) reads the same as prose and is not,
 * and a name in backticks is a command or a value, not a module.
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** `stem` before each of `parts`, as separate names. */
const spelledOut = (stem: string, parts: readonly string[], end = ""): string =>
  parts.map((part) => `${stem}${part.trim()}${end}`).join(", ");

/** The module names `text` lists, its three group forms spelled out. */
const listedModules = (text: string): readonly string[] =>
  text
    .replace(/([\w-]+-)\* \(([\w/-]+)\)/g, (_, stem: string, parts: string) => spelledOut(stem, parts.split("/")))
    .replace(/([\w-]*)\{([^{}]+)\}([\w.-]*\w)?/g, (_, stem: string, parts: string, end?: string) => spelledOut(stem, parts.split(","), end))
    .replace(/\b([a-z]+)(-[\w-]+(?:\/-[\w-]+)+)/g, (_, stem: string, parts: string) => spelledOut(stem, parts.split("/")))
    .split(/[·;:,()/]|\*\*(?: —)?|\n\n| and /)
    .map((entry) => (entry.split(" — ")[0] ?? "").trim().replace(/\.$/, ""))
    .filter((name) => /^[a-z]\w*-[\w*-]*\w$|^[a-z][\w*-]*\.(ts|mjs)$/.test(name));

/** The listed modules no path in `files` bears, as a file or a directory. */
const withoutFile = (modules: readonly string[], files: readonly string[]): readonly string[] => {
  const paths = files.map((file) => `/${file}/`).join("\n");
  return modules.filter((name) => !new RegExp(`/${name.replace(".", "\\.").replaceAll("*", "[\\w-]*")}(\\.\\w+)?/`).test(paths));
};

describe("the module names an appendix lists", () => {
  it.each([
    ["a-b.ts — what it does, in short ·\nc.ts/d-e.ts — two ·", ["a-b.ts", "c.ts", "d-e.ts"]],
    ["panel-* (kernel/verdict-source) — the machinery ·", ["panel-kernel", "panel-verdict-source"]],
    ["parse-{start,\nstop}-input, test-{mode}.ts.", ["parse-start-input", "parse-stop-input", "test-mode.ts"]],
    ["retro-facts/-record.ts — facts ·", ["retro-facts", "retro-record.ts"]],
    ["**orchestration/** — run-handle (anchored), a-store and b-runs (who), lock.", ["run-handle", "a-store", "b-runs"]],
  ])("are read from %j", (text, names) => {
    expect(listedModules(text)).toEqual(names);
  });

  it("are held to a whole file or directory name", () => {
    const files = ["core/run-call.ts", "core/spec-trace-edit.ts", "pre-tool-use/x.ts"];
    expect(withoutFile(["run-call", "run-call.ts", "spec-trace*.ts", "pre-tool-use"], files)).toEqual([]);
    expect(withoutFile(["run", "call.ts", "run-call.mjs", "run-calls"], files)).toEqual(["run", "call.ts", "run-call.mjs", "run-calls"]);
  });
});

it("every module the guard map's appendices list has a file", () => {
  const appendices = readFileSync(join(repoRoot, "docs/feature-guard-map.md"), "utf8").split(/^## Appendix .*$/m).slice(1);
  expect(appendices.map((appendix) => listedModules(appendix).length > 0)).toEqual([true, true, true]);
  const files = ["engine/src", "pi"].flatMap((root) => readdirSync(join(repoRoot, root), { recursive: true, encoding: "utf8" }));
  expect(withoutFile(appendices.flatMap(listedModules), files)).toEqual([]);
});
