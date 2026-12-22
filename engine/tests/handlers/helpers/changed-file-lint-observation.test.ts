/** The Changed-File Lint's shell (ADR-0164) over a real directory and Loom's own full-tier rules. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeChangedFileLint, lintRepositoryFiles } from "../../../src/handlers/helpers/changed-file-lint-observation";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { taskFixture } from "../../fixtures/task-lifecycle";

const NESTED_TERNARY = ["export const sign = (n: number): string => n > 0", "  ? \"+\"", "  : n < 0", "    ? \"-\"", "    : \"0\";", ""].join("\n");
const CLEAN = "export const double = (n: number): number => n * 2;\n";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function repository(files: Readonly<Record<string, string>>) {
  const root = canonicalTempDir("loom-changed-file-lint-");
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const TASK = taskFixture({ id: "T1", description: "d", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/sign.ts"] });

describe("observeChangedFileLint", () => {
  it("names the repository path, line and rule of a changed file that fails", () => {
    const linted = observeChangedFileLint(repository({ "src/sign.ts": NESTED_TERNARY, "src/double.ts": CLEAN }), TASK, ["src/sign.ts", "src/double.ts"]);
    if (!linted.ok || linted.value.kind !== "failing") throw new Error("a nested ternary fails full-tier lint");
    expect(linted.value.findings[0]).toMatch(/^src\/sign\.ts:3 \[no-nested-ternary\] /u);
    expect(linted.value.findings.join("\n")).not.toContain("src/double.ts");
  });

  it("is clean over clean files, over none, and over a file the Task deleted", () => {
    const root = repository({ "src/double.ts": CLEAN });
    for (const paths of [["src/double.ts"], [], ["src/deleted.ts"]]) {
      expect(observeChangedFileLint(root, TASK, paths)).toEqual({ ok: true, value: { kind: "clean" } });
    }
  });

  it("does not answer for a file outside the paths it was given", () => {
    expect(observeChangedFileLint(repository({ "src/sign.ts": NESTED_TERNARY, "src/double.ts": CLEAN }), TASK, ["src/double.ts"]))
      .toEqual({ ok: true, value: { kind: "clean" } });
  });
});

describe("lintRepositoryFiles", () => {
  it("returns an error, never a clean answer, when a rule file cannot be read", () => {
    const root = repository({ "src/double.ts": CLEAN, ".claude/linter/rules/config.json": "{ not json" });
    expect(lintRepositoryFiles(root, ["src/double.ts"])).toMatchObject({ ok: false });
  });
});
