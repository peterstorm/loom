/** The Changed-File Lint's shell (ADR-0164) over a real directory and Loom's own full-tier rules. */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeChangedFileLint, lintRepositoryFiles } from "../../../src/handlers/helpers/changed-file-lint-observation";
import { captureDeclaredArtifactBaseline } from "../../../src/utils/declared-artifact-snapshot";
import type { Task } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { git } from "../../fixtures/git-repository";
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

const taskDeclaring = (...file_list: string[]) =>
  taskFixture({ id: "T1", description: "d", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list });
const TASK = taskDeclaring("src/sign.ts", "src/double.ts", "src/deleted.ts");

/** The lint of a Task alone in its Wave, or beside `siblings`. */
const lintOf = (root: Parameters<typeof observeChangedFileLint>[0], task: Task, writes: readonly string[], siblings: readonly Task[] = []) =>
  observeChangedFileLint(root, task, writes, [task, ...siblings]);

/** The findings' places, or why there is no verdict. */
const placesOf = (linted: ReturnType<typeof observeChangedFileLint>): readonly string[] => {
  if (!linted.ok) throw new Error(linted.error);
  return linted.value.kind === "clean" ? [] : linted.value.findings.map((finding) => finding.slice(0, finding.indexOf(" ")));
};

describe("observeChangedFileLint", () => {
  it("names the repository path, line and rule of a changed file that fails", () => {
    const linted = lintOf(repository({ "src/sign.ts": NESTED_TERNARY, "src/double.ts": CLEAN }), TASK, ["src/sign.ts", "src/double.ts"]);
    if (!linted.ok || linted.value.kind !== "failing") throw new Error("a nested ternary fails full-tier lint");
    expect(linted.value.findings[0]).toMatch(/^src\/sign\.ts:3 \[no-nested-ternary\] /u);
    expect(linted.value.findings.join("\n")).not.toContain("src/double.ts");
  });

  it("is clean over clean files, over none, and over a file the Task deleted", () => {
    const root = repository({ "src/double.ts": CLEAN });
    for (const paths of [["src/double.ts"], [], ["src/deleted.ts"]]) {
      expect(lintOf(root, TASK, paths)).toEqual({ ok: true, value: { kind: "clean" } });
    }
  });

  it("does not answer for a file outside the paths it was given", () => {
    expect(lintOf(repository({ "src/sign.ts": NESTED_TERNARY, "src/double.ts": CLEAN }), TASK, ["src/double.ts"]))
      .toEqual({ ok: true, value: { kind: "clean" } });
  });

  it("lints a declared directory whole for one write below it, however the write is named", () => {
    const root = repository({ "src/feature/old.ts": NESTED_TERNARY, "src/feature/new.ts": CLEAN });
    git(root, ["init", "--quiet"]);
    const task = taskDeclaring("src/feature");
    const settled = placesOf(lintOf(root, task, ["src/feature"]));
    expect(settled).toEqual(["src/feature/old.ts:3"]);
    // The stop names the leaf its ledger recorded; the settlement names the declared artifact.
    expect(placesOf(lintOf(root, task, ["src/feature/new.ts"]))).toEqual(settled);
  });

  it("does not lint a write outside what the Task declared, which its scope check refuses", () => {
    const root = repository({ "src/sign.ts": NESTED_TERNARY });
    expect(placesOf(lintOf(root, taskDeclaring("src/double.ts"), ["src/sign.ts"]))).toEqual([]);
  });

  it("lints a file an earlier attempt changed after a rescope took it out of the declared files, as the Wave Gate does", () => {
    const root = repository({ "src/sign.ts": NESTED_TERNARY, "src/double.ts": CLEAN });
    const rescoped = { ...taskDeclaring("src/double.ts"), files_modified: ["src/double.ts", "src/sign.ts"] };
    expect(placesOf(lintOf(root, rescoped, rescoped.files_modified))).toEqual(["src/sign.ts:3"]);
  });

  it("leaves a file handed to another Task of the Wave to that Task, and keeps one a later Wave takes", () => {
    const root = repository({ "src/sign.ts": NESTED_TERNARY, "src/double.ts": CLEAN });
    const rescoped = { ...taskDeclaring("src/double.ts"), files_modified: ["src/sign.ts"] };
    const heir = { ...taskDeclaring("src"), id: "T2" };
    expect(placesOf(lintOf(root, rescoped, rescoped.files_modified, [heir]))).toEqual([]);
    expect(placesOf(lintOf(root, rescoped, rescoped.files_modified, [{ ...heir, wave: 2 }]))).toEqual(["src/sign.ts:3"]);
    // The Distill Task declares every implementation file, and lints only what it changes itself.
    expect(placesOf(lintOf(root, rescoped, rescoped.files_modified, [{ ...heir, agent: "distill-agent" }]))).toEqual(["src/sign.ts:3"]);
    // A file the Task still declares is its own, whoever else names it.
    expect(placesOf(lintOf(root, { ...rescoped, file_list: ["src/sign.ts"] }, ["src/sign.ts"], [heir]))).toEqual(["src/sign.ts:3"]);
  });

  it("does not hold the Task for a file its baseline proves restored, and does once the bytes differ", () => {
    const root = repository({ "src/sign.ts": NESTED_TERNARY });
    const task = { ...TASK, artifact_baseline: captureDeclaredArtifactBaseline(root, TASK.file_list ?? []) };
    expect(placesOf(lintOf(root, task, ["src/sign.ts"]))).toEqual([]);
    writeFileSync(join(root, "src/sign.ts"), `// changed\n${NESTED_TERNARY}`);
    expect(placesOf(lintOf(root, task, ["src/sign.ts"]))).toEqual(["src/sign.ts:4"]);
  });
});

describe("lintRepositoryFiles", () => {
  it("returns an error, never a clean answer, when a rule file cannot be read", () => {
    const root = repository({ "src/double.ts": CLEAN, ".claude/linter/rules/config.json": "{ not json" });
    expect(lintRepositoryFiles(root, ["src/double.ts"])).toMatchObject({ ok: false });
  });

  it("names the findings of the files it could judge beside the one it could not", () => {
    const root = repository({ "src/sign.ts": NESTED_TERNARY, "src/locked.ts": CLEAN });
    chmodSync(join(root, "src/locked.ts"), 0o000);
    const linted = lintRepositoryFiles(root, ["src/sign.ts", "src/locked.ts"]);
    if (linted.ok) throw new Error("an unreadable file has no verdict");
    expect(linted.error).toContain("src/locked.ts: ");
    expect(linted.error).toContain("the files it could judge have 1 finding(s), first src/sign.ts:3 [no-nested-ternary]");
  });
});
