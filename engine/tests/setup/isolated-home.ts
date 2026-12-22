/**
 * Vitest global setup (registered in `vitest.config.ts`, after
 * `run-temp-root.ts`): one empty home directory for the whole run.
 *
 * Pi's agent directory defaults to `<os.homedir()>/.pi/agent`, and the
 * routing loader falls back to the home agent directory's
 * `model-routing.json` whenever the active one has none
 * (`utils/model-routing-context.ts`). A suite that inherits the developer's
 * HOME therefore reads their live routing policy and `models.json`, and
 * passes or fails depending on whose machine runs it. So, before any worker
 * starts, HOME points at an empty directory inside the run's temp root, and
 * an ambient `PI_CODING_AGENT_DIR` (set when the suite runs inside a Pi
 * session) is removed. Workers and every child they spawn inherit both. A
 * test that needs an agent directory sets its own.
 *
 * The subagent directory is isolated the same way. Its default
 * (`DEFAULT_SUBAGENT_DIR`, `/tmp/claude-subagents`) is machine-global and live:
 * every running Loom session on the machine keeps its rosters, ledgers and
 * implementation sidecars there. A test that reads it sees other projects'
 * runtime state, and one that writes it plants files a live engine reads. So
 * `LOOM_SUBAGENT_DIR` points at an empty directory inside the run's temp root.
 * A test that needs its own sets it; a guard suite that judges commands naming
 * the default path passes the default explicitly
 * (`tests/fixtures/guard-decision.ts`).
 *
 * Loom's kept state (Change Gate receipts, the Branch Review ledger) defaults
 * to a place under HOME, so the variables that move it are removed: a CI job
 * that names its receipt directory would otherwise collect the suites' too.
 *
 * The engine store (ADR-0115) is switched off for the same reason: an
 * ambient `XDG_CACHE_HOME` is removed and `LOOM_ENGINE_STORE=off`, so no CLI
 * child redirects to a developer's materialized engine and no population
 * copies the package. A test of the store names its own directory.
 *
 * The one exception is named, not ambient: the installed-launcher acceptance
 * suite imports the developer's installed Pi extension code, so the agent
 * directory as it resolved before isolation is published under
 * `INSTALLED_PI_AGENT_DIR_ENV` (`tests/fixtures/installed-pi-agent-directory.ts`).
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PI_AGENT_DIRECTORY_VARIABLE, resolvePiAgentDirectory } from "../../src/core/pi-agent-directory";
import { ENGINE_STORE_OFF, ENGINE_STORE_VARIABLE } from "../../src/core/engine-store";
import { INSTALLED_PI_AGENT_DIR_ENV } from "../fixtures/installed-pi-agent-directory";
import { runTempRoot } from "../fixtures/run-temp-root";

export default function setup(): void {
  process.env[INSTALLED_PI_AGENT_DIR_ENV] = resolvePiAgentDirectory(process.env, homedir());
  const home = join(runTempRoot(), "home");
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  const subagents = join(runTempRoot(), "claude-subagents");
  mkdirSync(subagents, { recursive: true, mode: 0o700 });
  process.env.LOOM_SUBAGENT_DIR = subagents;
  delete process.env[PI_AGENT_DIRECTORY_VARIABLE];
  delete process.env.XDG_CACHE_HOME;
  delete process.env.XDG_STATE_HOME;
  delete process.env.LOOM_CHANGE_GATE_DIR;
  delete process.env.LOOM_BRANCH_REVIEW_DIR;
  process.env[ENGINE_STORE_VARIABLE] = ENGINE_STORE_OFF;
}
