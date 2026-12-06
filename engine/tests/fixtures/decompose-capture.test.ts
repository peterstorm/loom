/**
 * The decompose-capture fixture throws whenever it cannot do what a test
 * asked of it, so no test runs against a capture it only believes it made.
 */

import { afterEach, describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "./canonical-temp-dir";
import { admittedCaptureOf, captureDecomposition, decomposeAgentId, parsedDecomposition } from "./decompose-capture";

let dirs: string[] = [];
const originalStatePath = process.env.LOOM_STATE_PATH;

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  if (originalStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = originalStatePath;
});

const graphFile = (text: string): string => {
  const dir = canonicalTempDir("loom-capture-fixture-");
  dirs.push(dir);
  const path = join(dir, "active_task_graph.json");
  writeFileSync(path, text);
  return path;
};

describe("the decompose-capture fixture", () => {
  it("records the admitted capture of a payload in the graph it is given", () => {
    const path = graphFile(JSON.stringify({ current_phase: "decompose" }));
    captureDecomposition(JSON.stringify({ tasks: [] }), path);
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
      current_phase: "decompose",
      decompose_capture: admittedCaptureOf({ tasks: [] }),
    });
  });

  it("throws when there is no graph path, the graph is not an object, or the payload is not JSON", () => {
    delete process.env.LOOM_STATE_PATH;
    expect(() => captureDecomposition("{}")).toThrow("LOOM_STATE_PATH is unset");
    expect(() => captureDecomposition("{}", graphFile("[]"))).toThrow("is not a JSON object");
    expect(() => captureDecomposition("not json", graphFile("{}"))).toThrow(SyntaxError);
  });

  it("throws on a value that is not JSON data, and on a malformed agent id", () => {
    expect(() => parsedDecomposition({ tasks: [undefined] })).toThrow("the payload is not JSON data");
    expect(() => admittedCaptureOf(Number.NaN)).toThrow("the payload is not JSON data");
    expect(() => decomposeAgentId(" a1")).toThrow("a decompose agent id must be a trimmed, non-empty string");
  });
});
