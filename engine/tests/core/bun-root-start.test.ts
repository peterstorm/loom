/** How a Loom command starts bun, and how one is recognized with that start and without it (ADR-0230). */
import { describe, expect, it } from "vitest";
import { BUN_IN_ROOT, ROOT_START, scriptArguments, scriptOf, startedInRoot } from "../../src/core/bun-root-start";
import { loomCommandsAt } from "../fixtures/loom-package-root";

describe("startedInRoot", () => {
  it.each([[["--cwd=/"]], [["--cwd", "/"]], [["--smol", "--cwd=/"]]])("%j started bun in /", (execArgv) => {
    expect(startedInRoot(execArgv)).toBe(true);
  });

  it.each([[[]], [["--cwd=/repo"]], [["--cwd", "/repo"]], [["--cwd"]], [["/"]]])("%j did not", (execArgv) => {
    expect(startedInRoot(execArgv)).toBe(false);
  });
});

describe("scriptArguments", () => {
  const REST = ["helper", "run-tests"];

  it.each(["/loom/cli.ts", "$LOOM_DIR/cli.ts", "~/loom/cli.ts"])("%s is the same script with the start and without it", (script) => {
    expect(scriptArguments([ROOT_START, script, ...REST])).toEqual([script, ...REST]);
    expect(scriptArguments([script, ...REST])).toEqual([script, ...REST]);
    expect(scriptArguments([ROOT_START, "run", script, ...REST])).toEqual(["run", script, ...REST]);
  });

  it.each([["cli.ts"], ["./cli.ts"], ["run", "scripts/x.ts"], ["run"], [], [null]])("with the start, %j names no script a guard may take it for", (...args) => {
    expect(scriptArguments([ROOT_START, ...args])).toEqual([]);
  });

  it("knows the start only as bun's first option, in the one form Loom prints", () => {
    expect(scriptArguments(["cli.ts", ...REST])).toEqual(["cli.ts", ...REST]);
    for (const args of [["--cwd=/repo", "/loom/cli.ts"], ["--cwd", "/", "/loom/cli.ts"], ["/loom/cli.ts", ROOT_START]]) {
      expect(scriptArguments(args)).toEqual(args);
    }
  });
});

describe("scriptOf", () => {
  it.each([
    [["/loom/cli.ts", "helper"], "/loom/cli.ts"],
    [["run", "/loom/cli.ts"], "/loom/cli.ts"],
    [["x.ts"], "x.ts"],
    [[ROOT_START, "/loom/cli.ts", "helper"], "/loom/cli.ts"],
    [[ROOT_START, "run", "/loom/cli.ts"], "/loom/cli.ts"],
    [[ROOT_START, "x.ts"], null],
    [[ROOT_START, null, "/loom/cli.ts"], null],
    [["run"], null],
    [[], null],
  ])("bun %j runs %s", (args, script) => {
    expect(scriptOf(args)).toBe(script);
  });
});

it("is how a printed command begins", () => {
  expect(loomCommandsAt("/opt/loom").adoptEngineRevision.startsWith(`${BUN_IN_ROOT} '/opt/loom/engine/src/cli.ts' helper `)).toBe(true);
});
