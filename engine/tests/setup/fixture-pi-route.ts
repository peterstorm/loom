/**
 * Vitest global setup (registered in `vitest.config.ts`): one fake local Pi
 * route for the whole run.
 *
 * A Pi parent's spawn batch is refused unless every route it names answers
 * `GET {baseUrl}/models` (core/route-reachability.ts). Fixture Pi sessions
 * must therefore point at a route that answers, never at the operator's real
 * `~/.pi/agent/models.json`. This starts a loopback HTTP server listing the
 * catalog's local model and a fixture agent directory whose `models.json`
 * names it, plus an empty routing policy (see below), published to the workers
 * under `FIXTURE_PI_AGENT_DIR_ENV` (`tests/fixtures/fixture-pi-agent-directory.ts`,
 * which owns the read);
 * `tests/fixtures/pi-session.ts` sets `PI_CODING_AGENT_DIR` to that directory
 * for every fixture Pi session.
 *
 * The server has a thread of its own on purpose. A test worker blocks its event
 * loop in `spawnSync`, so it could not answer its own children, and Vitest's
 * main process transforms every test file: a pause longer than the route
 * probe's limit refused the batch of whichever test asked.
 */
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { DESKTOP_VLLM_ROUTE } from "../../src/core/model-profiles";
import { FIXTURE_PI_AGENT_DIR_ENV } from "../fixtures/fixture-pi-agent-directory";

/** The port `server` posts once it listens. A thread that ends first is an error: waiting on it would let Vitest exit cleanly with no test run. */
export async function postedPort(server: Worker): Promise<number> {
  // Stops both waits, so a later error of the thread is not taken by a listener nobody reads.
  const waiting = new AbortController();
  const ended = once(server, "exit", waiting).then(([code]) => { throw new Error(`fixture Pi route ended before it listened (exit code ${String(code)})`); });
  try {
    const [port]: unknown[] = await Promise.race([once(server, "message", waiting), ended]);
    return z.number("the fixture Pi route posted no TCP port").parse(port);
  } finally {
    waiting.abort();
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  const server = new Worker(new URL("./fixture-pi-route-server.mjs", import.meta.url), { workerData: { model: DESKTOP_VLLM_ROUTE.model } });
  const port = await postedPort(server);
  const agentDir = mkdtempSync(join(tmpdir(), "loom-fixture-pi-agent-"));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      [DESKTOP_VLLM_ROUTE.provider]: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: "openai-completions",
        models: [{ id: DESKTOP_VLLM_ROUTE.model }],
      },
    },
  }, null, 2));
  // A routing config with no rules, so the routing loader never falls back to
  // the operator's `~/.pi/agent/model-routing.json`: the spawn route gate
  // probes the route a child launches on, and that must not depend on the
  // machine running the suite.
  writeFileSync(join(agentDir, "model-routing.json"), JSON.stringify({
    schemaVersion: 1,
    defaultClass: "cloud",
    modelClasses: {},
    rules: [],
  }, null, 2));
  // Workers are started after global setup and inherit this environment.
  process.env[FIXTURE_PI_AGENT_DIR_ENV] = agentDir;
  return async () => {
    await server.terminate();
    rmSync(agentDir, { recursive: true, force: true });
  };
}
