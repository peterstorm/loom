/**
 * `start` accepts only the programs `ORCHESTRATION_START_PROGRAMS` names: the
 * pure parser refuses missing and inherited-prototype names, and the CLI's
 * refusal and usage line name every accepted program. The test runs the CLI so
 * the refusal comes from the route the parent actually calls.
 */
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE } from "../../fixtures/repository-roots";
import { ORCHESTRATION_START_PROGRAMS, parseOrchestrationStartProgram } from "../../../src/handlers/helpers/orchestration-operations";
import { PI_EXTENSION_RUNTIME_REVISION_ENV, PI_EXTENSION_RUNTIME_ROOT_ENV } from "../../../src/runtime-compatibility";

const cli = join(ENGINE, "src/cli.ts");

/** Run `body` in a fresh scratch directory and remove it afterwards. */
const withTempDir = (prefix: string, body: (base: string) => void): void => {
  const base = mkdtempSync(join(tmpdir(), prefix));
  try {
    body(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};

const runCli = (args: readonly string[], cwd: string) => {
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT: "" };
  delete env[PI_EXTENSION_RUNTIME_ROOT_ENV];
  delete env[PI_EXTENSION_RUNTIME_REVISION_ENV];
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
  withTempDir("loom-start-programs-", (base) => {
    const runDirectory = join(base, "runs", "run.1");
    const result = runCli(["start", ...program, "--runs-root", join(base, "runs"), "--run", runDirectory], base);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`start requires ${ORCHESTRATION_START_PROGRAMS.join(", ")}`);
    expect(existsSync(runDirectory)).toBe(false);
  });
});

it("refuses a bare start with no program and creates no Run Directory", () => {
  withTempDir("loom-start-bare-", (base) => {
    const result = runCli(["start"], base);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`start requires ${ORCHESTRATION_START_PROGRAMS.join(", ")}`);
    expect(readdirSync(base)).toEqual([]);
  });
});

it("names every accepted program in the usage line", () => {
  withTempDir("loom-start-usage-", (base) => {
    const result = runCli(["not-an-operation"], base);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`start   <${ORCHESTRATION_START_PROGRAMS.join("|")}>`);
  });
});
