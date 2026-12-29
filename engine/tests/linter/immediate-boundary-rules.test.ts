/**
 * The import-boundary rules run on every edit, not only at the Wave Gate: in
 * the G1 live pilot a contract Task wrote a forbidden `core/` import that only
 * full-tier lint at Wave Gate start caught, after the Task had settled.
 */

import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadRules, lintFile } from "../../src/linter/index";
import type { LintResult, Rule } from "../../src/linter/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { LOOM_RULES_DIR } from "./loom-project-config";

const DEFAULT_RULES_DIR = resolve(__dirname, "../../../lint-rules");
const programmaticNames = (rules: readonly Rule[]): readonly string[] =>
  rules.filter((rule) => rule.kind === "programmatic").map(({ name }) => name).sort();

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes `content` as the pilot's core types file in a project carrying Loom's
 *  own boundary config, and lints it in the immediate tier as the hook would. */
function lintCoreFile(content: string): LintResult {
  const root = canonicalTempDir("immediate-boundary-");
  cleanup.push(root);
  const file = join(root, "engine", "src", "core", "contract-status-types.ts");
  const rulesDir = join(root, ".claude", "linter", "rules");
  mkdirSync(join(root, "engine", "src", "core"), { recursive: true });
  mkdirSync(rulesDir, { recursive: true });
  copyFileSync(join(LOOM_RULES_DIR, "config.json"), join(rulesDir, "config.json"));
  writeFileSync(file, content);
  return lintFile(file, "immediate", DEFAULT_RULES_DIR, rulesDir, 5_000);
}

describe("immediate tier programmatic rules", () => {
  it("are exactly the rules whose own tier is immediate: the import-boundary pair, switch totality, the copied block, the wire cast, the unread failure and the dangling doc reference", () => {
    expect(programmaticNames(loadRules(DEFAULT_RULES_DIR, null, "immediate"))).toEqual([
      "no-cross-boundary-imports",
      "no-dangling-doc-reference",
      "no-duplicate-block",
      "no-io-in-pure-modules",
      "no-unread-failure",
      "no-wire-cast",
      "switch-totality",
    ]);
  });

  it("all still run in the full tier", () => {
    expect(programmaticNames(loadRules(DEFAULT_RULES_DIR, null, "full"))).toEqual(expect.arrayContaining([
      "max-function-lines",
      "no-cross-boundary-imports",
      "no-io-in-pure-modules",
    ]));
  });

  it.each([
    {
      label: "refuse the pilot's forbidden core/ import when the file is edited",
      content: 'import type { ParsedTaskGraph } from "../state-file-wire";\nexport type View = ParsedTaskGraph;\n',
      expected: { kind: "violations", violations: [expect.objectContaining({ rule: "no-cross-boundary-imports" })] },
    },
    {
      label: "pass the allowed import the pilot's fix used",
      content: 'import type { TaskGraph } from "../types";\nexport type View = TaskGraph;\n',
      expected: { kind: "pass" },
    },
    {
      label: "refuse wire output typed by assertion when the file is edited",
      content: "export const readView = (text: string): View => JSON.parse(text) as View;\nexport type View = { id: string };\n",
      expected: { kind: "violations", violations: [expect.objectContaining({ rule: "no-wire-cast", line: 1 })] },
    },
    {
      label: "refuse wire output typed by annotation when the file is edited",
      content: "export type View = { id: string };\nexport function readView(text: string): View {\n  const view: View = JSON.parse(text);\n  return view;\n}\n",
      expected: { kind: "violations", violations: [expect.objectContaining({ rule: "no-wire-cast", line: 3 })] },
    },
    {
      label: "refuse a failure nobody reads when the file is edited",
      content: "export function viewOf(read: Read): View | null {\n  return read.ok ? read.value : null;\n}\n",
      expected: { kind: "violations", violations: [expect.objectContaining({ rule: "no-unread-failure", line: 2 })] },
    },
    {
      label: "pass the same failure once the reason it is dropped is written above it",
      content: "export function viewOf(read: Read): View | null {\n  // unread-failure: a view that cannot be read is drawn as absent\n  return read.ok ? read.value : null;\n}\n",
      expected: { kind: "pass" },
    },
    {
      label: "pass wire output bound as unknown and handed to a parser",
      content: "export const readView = (text: string, parse: (raw: unknown) => string): string => {\n  const raw: unknown = JSON.parse(text);\n  return parse(raw);\n};\n",
      expected: { kind: "pass" },
    },
  ])("$label", ({ content, expected }) => {
    expect(lintCoreFile(content)).toMatchObject(expected);
  });
});
