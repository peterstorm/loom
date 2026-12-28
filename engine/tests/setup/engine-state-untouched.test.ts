/**
 * Pins the guard against state written under the real engine directory
 * (`engine-state-untouched.ts`), over directories of this file's own: writing
 * the real one would fail the files running beside this one. The setup file
 * itself runs in a child Vitest whose process runs in a temporary directory.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import config from "../../vitest.config";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { stateDirectoriesOf, stateWriteCheck } from "../fixtures/state-write-guard";

const ENGINE = fileURLToPath(new URL("../../", import.meta.url));
const VITEST = join(ENGINE, "node_modules/vitest");

describe("the guard against state written under the engine directory", () => {
  let root: string;
  let state: string;
  beforeEach(() => {
    root = canonicalTempDir("loom-state-write-guard-");
    state = join(root, ".claude", "state");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const graph = () => join(state, "active_task_graph.json");
  /** The file system's clock is coarse: two writes in one of its ticks get the same time. */
  const nextTick = () => sleep(20);

  it("is registered for every test file, and watches both harnesses' state directories", () => {
    expect(config).toMatchObject({ test: { setupFiles: expect.arrayContaining(["./tests/setup/engine-state-untouched.ts"]) } });
    expect(stateDirectoriesOf(root)).toEqual([state, join(root, ".pi", "state")]);
  });

  it("says nothing while the directory is left alone, absent or not at first", () => {
    const check = stateWriteCheck([state]);
    expect(check).not.toThrow();
    writeFileSync(graph(), "{}");
    expect(stateWriteCheck([state])).not.toThrow();
  });

  it("notices a graph that was written and removed again, once", async () => {
    const check = stateWriteCheck([join(root, "other"), state]);
    await nextTick();
    writeFileSync(graph(), "{}");
    rmSync(graph());
    expect(check).toThrow(`A test wrote state under ${state}: this one`);
    expect(check).not.toThrow();
  });

  it("notices a state directory that was absent at first, made, written and removed whole", async () => {
    const check = stateWriteCheck([state]);
    await nextTick();
    mkdirSync(state, { recursive: true });
    writeFileSync(graph(), "{}");
    rmSync(join(root, ".claude"), { recursive: true });
    expect(check).toThrow(state);
  });

  it("notices a graph rewritten in place", async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(graph(), "{}");
    const check = stateWriteCheck([state]);
    await nextTick();
    writeFileSync(graph(), "{ }");
    expect(check).toThrow(state);
  });

  it("fails, as the setup file, the test that wrote and the file that wrote outside its tests, and no other", () => {
    const test = (name: string, body: string) => writeFileSync(join(root, `${name}.test.mjs`),
      `import { afterAll, test } from ${JSON.stringify(join(VITEST, "dist/index.js"))};\n` +
      `import { rmSync, writeFileSync } from "node:fs";\n` +
      `const write = () => { writeFileSync(".claude/state/graph.json", "{}"); rmSync(".claude", { recursive: true }); };\n${body}\n`);
    test("in-a-test", `test("writes", write); test("writes nothing", () => {});`);
    test("outside", `test("passes", () => {}); afterAll(write);`);
    test("clean", `test("writes nothing", () => {});`);
    writeFileSync(join(root, "vitest.config.mjs"),
      `export default { test: { setupFiles: [${JSON.stringify(join(ENGINE, "tests/setup/engine-state-untouched.ts"))}] } };\n`);
    const report = join(root, "report.json");
    const child = spawnSync(process.execPath, [join(VITEST, "vitest.mjs"), "run", "--root", root, "--reporter=json", "--outputFile", report,
      "--maxWorkers=1", "--no-file-parallelism"], { cwd: root, encoding: "utf8", timeout: 14_000 });
    expect(child.status, child.stderr).toBe(1);
    const { testResults } = JSON.parse(readFileSync(report, "utf8")) as {
      testResults: { name: string; status: string; message: string; assertionResults: { title: string; status: string; failureMessages: string[] }[] }[];
    };
    const files = Object.fromEntries(testResults.map(({ name, status, message, assertionResults }) =>
      [name.slice(root.length + 1), { status, message, tests: assertionResults.map((result) => [result.title, result.status]) }]));
    expect(files).toEqual({
      "in-a-test.test.mjs": { status: "failed", message: expect.any(String), tests: [["writes", "failed"], ["writes nothing", "passed"]] },
      "outside.test.mjs": { status: "failed", message: expect.stringContaining("A test wrote state under"), tests: [["passes", "passed"]] },
      "clean.test.mjs": { status: "passed", message: "", tests: [["writes nothing", "passed"]] },
    });
  });
});
