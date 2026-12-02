/**
 * The shell's one handling of a refused package root. `installedLoomPackageRoot`
 * runs at import in the engine and the Pi extension: a root no printed command
 * can be built on stops the process there, naming why, and an admitted root
 * passes through unchanged.
 */

import { describe, expect, it } from "vitest";
import { ENGINE_LAUNCHER_ROOT_VARIABLE } from "../../src/core/engine-store";
import { enteredLoomCommands, installedLoomPackageRoot, LOOM_COMMANDS } from "../../src/utils/loom-package-root";

describe("installedLoomPackageRoot", () => {
  it("returns an absolute root unchanged", () => {
    expect(installedLoomPackageRoot("/opt/loom")).toBe("/opt/loom");
  });

  it.each([
    ["a relative path", "opt/loom", /the Loom package root "opt\/loom" must be an absolute path/],
    ["a trailing separator", "/opt/loom/", /the Loom package root "\/opt\/loom\/" must not end in a path separator/],
    ["a control character", "/opt/lo\nom", /the Loom package root "\/opt\/lo\\nom" must not hold a control character/],
  ])("stops on %s, naming the refusal", (_name, path, reason) => {
    expect(() => installedLoomPackageRoot(path)).toThrow(/^the executing Loom package cannot name itself in a printed command: /);
    expect(() => installedLoomPackageRoot(path)).toThrow(reason);
  });
});

describe("enteredLoomCommands (loom#245)", () => {
  it("names the package the launcher entered, so an adoption runs the engine it moves the graph to", () => {
    expect(enteredLoomCommands({ [ENGINE_LAUNCHER_ROOT_VARIABLE]: "/plugins/loom-entered" }).adoptEngineRevision)
      .toContain("'/plugins/loom-entered/engine/src/cli.ts' helper orchestration adopt-engine-revision");
  });

  it.each([
    ["no launcher root", {}],
    ["a relative launcher root", { [ENGINE_LAUNCHER_ROOT_VARIABLE]: "plugins/loom" }],
    ["a launcher root with a trailing separator", { [ENGINE_LAUNCHER_ROOT_VARIABLE]: "/plugins/loom/" }],
  ])("falls back to the running package's commands for %s", (_label, env) => {
    expect(enteredLoomCommands(env)).toBe(LOOM_COMMANDS);
  });
});
