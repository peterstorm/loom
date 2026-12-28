/**
 * A Pi parent whose `model-routing.json` sends the refutation verifiers to
 * `agy` and leaves every other child on its catalog route. A verifier routed
 * there has no Pi tool, so its request must read as one a CLI backend takes.
 */
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "./canonical-temp-dir";
import { withEnvOverlay } from "./env-overlay";
import { fixturePiAgentDirectory } from "./fixture-pi-agent-directory";

export async function withVerifiersOnAgy<T>(operation: () => Promise<T>): Promise<T> {
  const directory = canonicalTempDir("loom-verifiers-on-agy-");
  try {
    copyFileSync(join(fixturePiAgentDirectory(), "models.json"), join(directory, "models.json"));
    writeFileSync(join(directory, "model-routing.json"), JSON.stringify({
      schemaVersion: 1,
      defaultClass: "cloud",
      modelClasses: {},
      targets: { gemini: { model: "agy/gemini-helium", thinkingLevel: "high" } },
      rules: [{
        id: "verifiers-use-gemini",
        when: { parentClass: "cloud", workload: "subagent", agent: "review-verifier-agent" },
        use: { kind: "named", target: "gemini" },
      }],
    }));
    return await withEnvOverlay(
      { PI_CODING_AGENT_DIR: directory, PI_PROVIDER: "openai-codex", PI_MODEL: "gpt-5.6-sol" }, operation);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
