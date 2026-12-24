/** The fixture Pi route answers whatever the process that started it is doing: Vitest's main process transforms every test file, and a refused route refuses the spawn under test. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DESKTOP_VLLM_ROUTE } from "../../src/core/model-profiles";
import { FIXTURE_PI_AGENT_DIR_ENV, fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { withEnvOverlay } from "../fixtures/env-overlay";
import setup from "./fixture-pi-route";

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
        const { providers } = JSON.parse(readFileSync(join(directory, "models.json"), "utf8")) as { providers: Record<string, { baseUrl: string }> };
        base = providers[DESKTOP_VLLM_ROUTE.provider]?.baseUrl ?? "none";
        expect(askedWhileBlocked(`${base}/models`)).toBe(`200 {"object":"list","data":[{"id":"${DESKTOP_VLLM_ROUTE.model}","object":"model"}]}`);
        expect(askedWhileBlocked(`${base}/other`)).toBe("404 {}");
      } finally {
        await teardown();
      }
      expect(existsSync(directory)).toBe(false);
      expect(askedWhileBlocked(`${base}/models`)).toBe("TypeError");
    });
  });
});
