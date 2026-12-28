/** What a process does before it ends: its programs are stopped, and then what their runs left on disk is taken away. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const module = (name: string) => fileURLToPath(new URL(`../../../pi/${name}.ts`, import.meta.url));
const AMPLE = { firstAnswerMs: 20_000, silenceMs: 20_000, totalMs: 20_000, finishMs: 20_000 };
let dir: string;
let parent: ChildProcess;
beforeEach(() => { dir = canonicalTempDir("loom-process-end-test-"); });
afterEach(() => {
  if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const said = (name: string): string => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
const waitUntil = async (holds: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 200 && !holds(); turn += 1) await new Promise((next) => setTimeout(next, 25));
  expect(holds()).toBe(true);
};

/** A parent with a run whose program writes into the run's folder without a pause, and one with no program yet. */
const startParent = async (more: string): Promise<Readonly<{ folders: readonly string[]; ended: Promise<number | string | null> }>> => {
  const writer = `const fs = require("fs"); let n = 0; for (;;) { fs.writeFileSync("f" + (n += 1) % 500, "x"); if (n === 5) fs.writeFileSync(${JSON.stringify(join(dir, "writes"))}, "x"); }`;
  writeFileSync(join(dir, "parent.ts"), `import { runCliProcess } from ${JSON.stringify(module("cli-process"))};
    import { inRunFolder } from ${JSON.stringify(module("run-folder"))};
    import { appendFileSync, existsSync } from "node:fs";
    import { createRequire } from "node:module";
    const require = createRequire(${JSON.stringify(module("cli-process"))});
    ${more}
    const told = (folder) => appendFileSync("folders", folder + "\\n");
    void inRunFolder("loom-process-end-test", (folder) => { told(folder); return new Promise((next) => setTimeout(next, 1500)); });
    void inRunFolder("loom-process-end-test", async (folder) => {
      told(folder);
      const end = await runCliProcess({ command: process.execPath, args: ["-e", ${JSON.stringify(writer)}], cwd: folder, env: process.env, limits: ${JSON.stringify(AMPLE)}, onLine: () => "answering" });
      appendFileSync("end", String(end.stopped) + (existsSync(folder) ? " in its folder" : " without it"));
    });`);
  parent = spawn("bun", [join(dir, "parent.ts")], { cwd: dir, stdio: "ignore" });
  const ended = new Promise<number | string | null>((resolve) => { parent.on("exit", (code, signal) => resolve(signal ?? code)); });
  await waitUntil(() => said("writes") !== "");
  return { folders: said("folders").trim().split("\n"), ended };
};

describe.skipIf(process.platform === "win32")("a process that ends before its runs do", () => {
  it.each([
    ["on Ctrl-C", "", "SIGINT"],
    ["on Ctrl-C with the library loaded through which Pi locks its files", `require("proper-lockfile"); setInterval(() => {}, 1000);`, "SIGINT"],
    ["by itself", `setInterval(() => { if (existsSync("writes")) process.exit(4); }, 20);`, 4],
  ])("leaves none of their folders behind when it ends %s", async (_how, more, end) => {
    const { folders, ended } = await startParent(more);
    if (end === "SIGINT") parent.kill("SIGINT");
    expect(await ended).toBe(end);
    expect(folders).toHaveLength(2);
    expect(folders.filter((folder) => existsSync(folder))).toEqual([]);
  });

  it("leaves a run its folder on a Ctrl-C that the process lives through", async () => {
    const { folders } = await startParent(`process.on("SIGINT", () => {}); setInterval(() => {}, 1000);`);
    parent.kill("SIGINT");
    await waitUntil(() => said("end") !== "");
    expect(said("end")).toBe("aborted in its folder");
    await waitUntil(() => folders.every((folder) => !existsSync(folder)));
    expect(parent.signalCode).toBeNull();
  });
});
