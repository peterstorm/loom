/**
 * `start` refuses a missing or inherited-prototype program name, and its
 * refusal names every program `start` accepts. The list is pure data
 * (`ORCHESTRATION_START_PROGRAMS`); the test runs the CLI so the refusal comes
 * from the route the parent actually calls.
 */
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCHESTRATION_START_PROGRAMS } from "../../../src/handlers/helpers/orchestration-operations";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const cli = join(repoRoot, "engine/src/cli.ts");

it.each([[[]], [["toString"]], [["constructor"]]])("refuses start with program %j and creates no Run Directory", (program) => {
  const base = mkdtempSync(join(tmpdir(), "loom-start-programs-"));
  const runDirectory = join(base, "runs", "run.1");
  const env = { ...process.env };
  delete env.LOOM_PI_EXTENSION_RUNTIME_ROOT;
  delete env.LOOM_PI_EXTENSION_RUNTIME_REVISION;
  try {
    const result = spawnSync(
      "bun",
      [cli, "helper", "orchestration", "start", ...program, "--runs-root", join(base, "runs"), "--run", runDirectory],
      { cwd: base, encoding: "utf8", env },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`start requires ${ORCHESTRATION_START_PROGRAMS.join(", ")}`);
    expect(existsSync(runDirectory)).toBe(false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
