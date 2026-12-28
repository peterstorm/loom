/** The folder of a run, which is gone after it however it ends. */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inRunFolder } from "../../../pi/run-folder";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const RUN_FOLDER = fileURLToPath(new URL("../../../pi/run-folder.ts", import.meta.url));
let dir: string;
beforeEach(() => { dir = canonicalTempDir("loom-run-folder-test-"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the folder of a run", () => {
  it("is this user's alone, and is gone after the run, also after one that throws", async () => {
    const seen: string[] = [];
    const use = (then: () => string) => inRunFolder("loom-run-folder-test", async (folder) => {
      seen.push(folder);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      writeFileSync(join(folder, "secret"), "x");
      return then();
    });
    expect(await use(() => "done")).toBe("done");
    await expect(use(() => { throw new Error("broke off"); })).rejects.toThrow("broke off");
    expect(seen).toHaveLength(2);
    expect(seen.filter((folder) => existsSync(folder))).toEqual([]);
  });

  it("listens for the end of the process only while a run lasts, however many there are", async () => {
    const before = process.listenerCount("exit");
    let during = 0;
    await Promise.all([1, 2, 3].map(() => inRunFolder("loom-run-folder-test", async () => {
      await new Promise((next) => setTimeout(next, 10));
      during = Math.max(during, process.listenerCount("exit"));
    })));
    expect([during, process.listenerCount("exit")]).toEqual([before + 1, before]);
  });

  it("is gone when the process ends before the run does, each of several, and an undoing that fails keeps no other from being done", () => {
    writeFileSync(join(dir, "parent.ts"), `import { inRunFolder, undoneAtExit } from ${JSON.stringify(RUN_FOLDER)};
      import { writeFileSync } from "node:fs";
      const forever = new Promise(() => {});
      void undoneAtExit(() => { throw new Error("cannot"); }, () => forever);
      for (let n = 0; n < 2; n += 1) void inRunFolder("loom-run-folder-test", (folder) => { writeFileSync(folder + "/f", ""); console.log(folder); return forever; });
      setTimeout(() => process.exit(4), 50);`);
    const ended = spawnSync("bun", [join(dir, "parent.ts")], { encoding: "utf8", timeout: 15_000 });
    expect(ended).toMatchObject({ status: 4, stderr: "" });
    const folders = ended.stdout.trim().split("\n");
    expect(folders).toHaveLength(2);
    expect(folders.filter((folder) => existsSync(folder))).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("costs a run its answer in no case: one that cannot be removed is told of", async () => {
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    let left = "";
    try {
      expect(await inRunFolder("loom-run-folder-test", async (folder) => {
        left = folder;
        mkdirSync(join(folder, "closed", "in"), { recursive: true });
        chmodSync(join(folder, "closed"), 0o500);
        return "answer";
      })).toBe("answer");
      expect(written.mock.calls.map(([text]) => String(text)).join("")).toContain(`the folder of a run could not be removed: `);
    } finally {
      written.mockRestore();
      chmodSync(join(left, "closed"), 0o700);
      rmSync(left, { recursive: true });
    }
  });
});
