/**
 * The stand-ins for `claude` and `agy` on a PATH of their own, beside a Pi agent
 * directory with Loom's rendered definitions: what a test needs to run a CLI
 * program in the place of a Pi child, end to end but for the model.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalTempDir } from "./canonical-temp-dir";
import { writeFakeAgyChild } from "./fake-agy-child";
import { writeFakeClaudeChild } from "./fake-claude-child";
import { fixturePiAgentDirectory } from "./fixture-pi-agent-directory";

/** The Loom checkout under test. */
export const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url));

/** `env` is what makes a run find them, and nothing of the developer's. */
export function installCliPrograms(name: string): Readonly<{ temp: string; piAgentDir: string; env: Readonly<Record<string, string | undefined>> }> {
  const temp = canonicalTempDir(name);
  const [piAgentDir, home, bin, scratch] = [join(temp, "pi-agent"), join(temp, "home"), join(temp, "bin"), join(temp, "tmp")];
  for (const directory of [home, bin, scratch]) mkdirSync(directory);
  execFileSync("bash", [join(PACKAGE, "scripts/sync-pi-agents.sh")], {
    cwd: PACKAGE, env: { ...process.env, PI_CODING_AGENT_DIR: piAgentDir, HOME: home, PI_PROVIDER: "", PI_MODEL: "" },
  });
  cpSync(join(fixturePiAgentDirectory(), "models.json"), join(piAgentDir, "models.json"));
  writeFakeClaudeChild(bin);
  writeFakeAgyChild(bin);
  return Object.freeze({
    temp, piAgentDir,
    env: Object.freeze({
      LOOM_STATE_PATH: undefined, LOOM_ORCHESTRATION_RUNS_ROOT: undefined, LOOM_ORCHESTRATION_RUN_DIR: undefined,
      PI_CODING_AGENT_DIR: piAgentDir, PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: scratch,
      CLAUDE_BIN: undefined, AGY_BIN: undefined, FAKE_CHILD_BREAKS: undefined,
    }),
  });
}
