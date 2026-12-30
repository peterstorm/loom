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
    const entered = enteredLoomCommands({ [ENGINE_LAUNCHER_ROOT_VARIABLE]: "/plugins/loom-entered" });
    expect(entered.ok && entered.value.adoptEngineRevision)
      .toContain("'/plugins/loom-entered/engine/src/cli.ts' helper orchestration adopt-engine-revision");
  });

  it("names the running package when no launcher published a root", () => {
    expect(enteredLoomCommands({})).toEqual({ ok: true, value: LOOM_COMMANDS });
  });

  it.each([
    ["a relative one", "plugins/loom", "relative"],
    ["one with a trailing separator", "/plugins/loom/", "trailing-separator"],
    ["an empty one", "", "relative"],
  ])("never names the running package for a root it cannot use: %s is the refusal", (_label, root, kind) => {
    expect(enteredLoomCommands({ [ENGINE_LAUNCHER_ROOT_VARIABLE]: root }))
      .toMatchObject({ ok: false, error: { kind, message: expect.stringContaining(JSON.stringify(root)) } });
  });
});
