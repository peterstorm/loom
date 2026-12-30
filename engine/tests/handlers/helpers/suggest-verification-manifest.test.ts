/**
 * `helper suggest-verification-manifest` (ADR-0224): what it prints is what
 * `helper write-verification-manifest` installs, in a repository that has
 * neither a manifest nor a TaskGraph.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSuggestVerificationManifestHandler } from "../../../src/handlers/helpers/suggest-verification-manifest";
import writeVerificationManifest from "../../../src/handlers/helpers/write-verification-manifest";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";

const originalCwd = process.cwd();
const originalStatePath = process.env.LOOM_STATE_PATH;
const temporary: string[] = [];
afterEach(() => {
  process.chdir(originalCwd);
  if (originalStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = originalStatePath;
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function repository(packageJson: string | null): string {
  const root = canonicalTempDir("loom-suggest-manifest-");
  temporary.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  if (packageJson !== null) writeFileSync(join(root, "package.json"), packageJson);
  return root;
}

async function suggest(root: string, args: readonly string[] = []) {
  const printed: string[] = [];
  const explained: string[] = [];
  const handler = createSuggestVerificationManifestHandler((text) => { printed.push(text); }, (text) => { explained.push(text); }, () => root);
  const result = await handler("", [...args]);
  return { result, printed: printed.join(""), explained: explained.join("") };
}

const VITEST = JSON.stringify({ scripts: { test: "vitest run" } });

describe("helper suggest-verification-manifest", () => {
  it("prints a manifest the installer takes as it is, and says elsewhere why this runner", async () => {
    const root = repository(VITEST);
    writeFileSync(join(root, ".gitignore"), ".loom/completion-reports/\n");
    process.chdir(root);
    process.env.LOOM_STATE_PATH = join(root, ".claude", "state", "active_task_graph.json");

    const { result, printed, explained } = await suggest(root);

    expect(result).toEqual({ kind: "passthrough" });
    expect(explained).toBe("suggest-verification-manifest: vitest (package.json scripts.test runs `vitest run`)\n");
    expect(await writeVerificationManifest(printed, [])).toEqual({ kind: "passthrough" });
    expect(readFileSync(join(root, ".loom", "verification-manifest.json"), "utf8")).toBe(printed);
  });

  it("prints a named preset, whatever the repository shows", async () => {
    const { printed, explained } = await suggest(repository(VITEST), ["--preset", "node-test"]);
    expect(printed).toContain("--test-reporter=junit");
    expect(explained).toContain("node-test (--preset)");
  });

  it.each([
    ["no known runner", JSON.stringify({ name: "plain" }), [], "no known test runner was detected. Name one with --preset"],
    ["a broken package.json", "{", [], "no known test runner was detected (package.json is not valid JSON"],
    ["an unknown preset", VITEST, ["--preset", "karma"], "unknown preset karma; one of vitest"],
    ["a preset without a name", VITEST, ["--preset"], "--preset needs one of vitest"],
    ["an unknown argument", VITEST, ["--manifest"], "unknown or unconsumed argument(s): --manifest"],
  ])("refuses %s and prints no manifest", async (_case, packageJson, args, message) => {
    const { result, printed } = await suggest(repository(packageJson), args);
    expect(result).toEqual({ kind: "error", message: expect.stringContaining(message) });
    expect(printed).toBe("");
  });

  it("refuses outside a Git repository", async () => {
    const root = canonicalTempDir("loom-suggest-manifest-plain-");
    temporary.push(root);
    expect((await suggest(root)).result).toMatchObject({ kind: "error", message: expect.stringContaining("Git repository") });
  });
});
