/**
 * `start` accepts only the programs `ORCHESTRATION_START_PROGRAMS` names: the
 * pure parser refuses missing and inherited-prototype names, and the CLI's
 * refusal and usage line name every accepted program. The test runs the CLI so
 * the refusal comes from the route the parent actually calls.
 */
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCHESTRATION_START_PROGRAMS, parseOrchestrationStartProgram } from "../../../src/handlers/helpers/orchestration-operations";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const cli = join(repoRoot, "engine/src/cli.ts");

const runCli = (args: readonly string[], cwd: string) => {
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT: "" };
  delete env.LOOM_PI_EXTENSION_RUNTIME_ROOT;
  delete env.LOOM_PI_EXTENSION_RUNTIME_REVISION;
  return spawnSync("bun", [cli, "helper", "orchestration", ...args], { cwd, encoding: "utf8", env });
};

it("declares every start program once in canonical order", () => {
  expect(ORCHESTRATION_START_PROGRAMS).toEqual([
    "standalone-review",
    "wave-gate",
    "remediation",
    "standalone-disposition",
    "security-verification",
    "architecture-panel",
  ]);
});

it("parses only the declared start programs", () => {
  for (const program of ORCHESTRATION_START_PROGRAMS) expect(parseOrchestrationStartProgram(program)).toBe(program);
  for (const unknown of [undefined, "", "toString", "constructor", "__proto__"]) expect(parseOrchestrationStartProgram(unknown)).toBeNull();
});

it.each([[[]], [["toString"]], [["constructor"]]])("refuses start with program %j and creates no Run Directory", (program) => {
  const base = mkdtempSync(join(tmpdir(), "loom-start-programs-"));
  const runDirectory = join(base, "runs", "run.1");
  try {
    const result = runCli(["start", ...program, "--runs-root", join(base, "runs"), "--run", runDirectory], base);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`start requires ${ORCHESTRATION_START_PROGRAMS.join(", ")}`);
    expect(existsSync(runDirectory)).toBe(false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it("refuses a bare start with no program and creates no Run Directory", () => {
  const base = mkdtempSync(join(tmpdir(), "loom-start-bare-"));
  try {
    const result = runCli(["start"], base);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`start requires ${ORCHESTRATION_START_PROGRAMS.join(", ")}`);
    expect(existsSync(join(base, "runs"))).toBe(false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it("names every accepted program in the usage line", () => {
  const base = mkdtempSync(join(tmpdir(), "loom-start-usage-"));
  try {
    const result = runCli(["not-an-operation"], base);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`start   <${ORCHESTRATION_START_PROGRAMS.join("|")}>`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
