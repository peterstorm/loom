/** `endingFor`: a fake runner exits as the report it left says, so a test sees a failed exit only where it asks for one (loom#420). */
import { describe, expect, it } from "vitest";
import { CLEAN_EXIT, endingFor, FAILED_EXIT } from "./stop-check-runners";
import { junitReport } from "./task-mutation";

const report = (outcome: "passed" | "failed") => junitReport([{ file: "src/a.test.ts", name: "a", outcome }]);

describe("endingFor", () => {
  it("exits 0 when every test passed, and 1 when one failed or no report was left", () => {
    expect(endingFor(report("passed"))).toEqual(CLEAN_EXIT);
    expect(endingFor(report("failed"))).toEqual(FAILED_EXIT);
    expect(endingFor(null)).toEqual(FAILED_EXIT);
  });

  it("has no exit code when the run was stopped", () => {
    expect(endingFor(report("passed"), true, "SIGKILL")).toEqual({ exitCode: null, timedOut: true, signal: "SIGKILL" });
    expect(endingFor(report("passed"), false, "SIGTERM")).toEqual({ exitCode: null, timedOut: false, signal: "SIGTERM" });
  });
});
