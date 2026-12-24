/** The fixture Pi route answers whatever the process that started it is doing: Vitest's main process transforms every test file, and a refused route refuses the spawn under test. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { DESKTOP_VLLM_ROUTE } from "../../src/core/model-profiles";
import { readModelsProvider } from "../../src/utils/route-endpoint";
import { FIXTURE_PI_AGENT_DIR_ENV, fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { withEnvOverlay } from "../fixtures/env-overlay";
import setup, { postedPort } from "./fixture-pi-route";

/** What `url` answers, asked by a child while this process waits and can answer nothing itself. */
const askedWhileBlocked = (url: string): string => execFileSync(process.execPath, ["-e",
  `fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(3000) }).then(async (r) => console.log(r.status, await r.text()), (e) => console.log(e.name))`,
], { encoding: "utf8" }).trim();

describe("the fixture Pi route", () => {
  it("answers while the process that started it is blocked, and is gone after the run", async () => {
    await withEnvOverlay({ [FIXTURE_PI_AGENT_DIR_ENV]: undefined }, async () => {
      const teardown = await setup();
      let directory = "";
      let base = "";
      try {
        directory = fixturePiAgentDirectory();
        const declared = readModelsProvider(directory, DESKTOP_VLLM_ROUTE.provider);
        base = declared.ok ? declared.provider?.baseUrl ?? "undeclared" : declared.error;
        expect(askedWhileBlocked(`${base}/models`)).toBe(`200 {"object":"list","data":[{"id":"${DESKTOP_VLLM_ROUTE.model}","object":"model"}]}`);
        expect(askedWhileBlocked(`${base}/other`)).toBe("404 {}");
      } finally {
        await teardown();
      }
      expect(existsSync(directory)).toBe(false);
      expect(askedWhileBlocked(`${base}/models`)).toBe("TypeError");
    });
  });

  it("leaves a later error of the server thread to be reported", async () => {
    const server = new Worker("require('node:worker_threads').parentPort.postMessage(80)", { eval: true });
    expect(await postedPort(server)).toBe(80);
    expect(server.listenerCount("error")).toBe(0);
    await server.terminate();
  });

  it.each([
    ["ends before it listens", "process.exit(3)", "ended before it listened (exit code 3)"],
    ["fails", "throw new Error('no socket')", "no socket"],
    ["posts something else", "require('node:worker_threads').parentPort.postMessage('soon')", "posted no TCP port"],
  ])("refuses a server thread that %s", async (_what, script, message) => {
    await expect(postedPort(new Worker(script, { eval: true }))).rejects.toThrow(message);
  });
});
