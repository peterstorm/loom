/** Following a suite writes to stderr and never changes what the suite answers (loom#257). */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FULL_TIER_LINT_CHECK_ID, engineCheckResult } from "../../../src/core/completion-suite";
import { parseOrchestrationRunId } from "../../../src/core/orchestration-contract";
import type { SuiteStep } from "../../../src/core/wave-suite-progress";
import { followSuite } from "../../../src/handlers/helpers/wave-suite-follower";
import { value } from "../../fixtures/parse-result";

const LINT = "loom:full-tier-lint";
const step = (): SuiteStep => ({ runId: value(parseOrchestrationRunId("run.gate")), checkId: FULL_TIER_LINT_CHECK_ID, position: "1 of 1" });

/** A clock that reads each of `times` once, in turn. */
function clock(...times: readonly string[]) {
  const left = [...times];
  return () => Date.parse(left.shift() ?? "the clock was read too often");
}

describe("following a check", () => {
  it("tells when it started, when it ended and how long it took", async () => {
    const lines: string[] = [];
    const now = clock("2026-12-27T03:11:04.000Z", "2026-12-27T03:21:22.500Z");
    const { run } = followSuite({ now, writeLine: (line) => { lines.push(line); } });
    await run(step(), () => 1 as const, (exitCode) => engineCheckResult(FULL_TIER_LINT_CHECK_ID, exitCode).outcome);
    const check = { runId: "run.gate", check: LINT, position: "1 of 1" };
    expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
      { kind: "wave-suite-check-started", at: "2026-12-27T03:11:04.000Z", ...check },
      { kind: "wave-suite-check-ended", at: "2026-12-27T03:21:22.500Z", ...check, outcome: "exit 1", durationMs: 618_500 },
    ]);
  });

  it("tells which run's pass answers a check", () => {
    const lines: string[] = [];
    const { reused } = followSuite({ now: clock("2026-12-27T03:11:04.000Z"), writeLine: (line) => { lines.push(line); } });
    reused(step(), value(parseOrchestrationRunId("run.earlier")));
    expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
      { kind: "wave-suite-check-reused", at: "2026-12-27T03:11:04.000Z", runId: "run.gate", check: LINT, position: "1 of 1", reusedFrom: "run.earlier" },
    ]);
  });

  it("answers what the check answered, though no line can be written", async () => {
    const attempts: string[] = [];
    const { run } = followSuite({ now: () => 0, writeLine: (line) => { attempts.push(line); throw new Error("EPIPE"); } });
    const answer = { exitCode: 1 as const };
    expect(await run(step(), () => answer, ({ exitCode }) => engineCheckResult(FULL_TIER_LINT_CHECK_ID, exitCode).outcome)).toBe(answer);
    expect(attempts).toHaveLength(2);
  });

  it("leaves a check's own fault to the suite, after telling only that it started", async () => {
    const lines: string[] = [];
    const { run } = followSuite({ now: () => 0, writeLine: (line) => { lines.push(line); } });
    await expect(run(step(), () => Promise.reject(new Error("the check broke")), () => ({ kind: "no-outcome", reason: "cancelled" })))
      .rejects.toThrow("the check broke");
    expect(lines).toEqual([expect.stringContaining("wave-suite-check-started")]);
  });
});

describe("production's stderr", () => {
  const FOLLOWER = join(import.meta.dirname, "../../../src/handlers/helpers/wave-suite-follower.ts");
  /** Follows one check with the production ports once told to, then says on stdout how the lines went. */
  const SCRIPT = `
    import { followSuite, STDERR_FOLLOWER } from ${JSON.stringify(FOLLOWER)};
    await new Promise((resolve) => process.stdin.once("data", resolve));
    let refused = 0;
    const writeLine = (line) => { try { STDERR_FOLLOWER.writeLine(line); } catch (cause) { refused += 1; throw cause; } };
    const { run } = followSuite({ ...STDERR_FOLLOWER, writeLine });
    const step = { runId: "run.gate", checkId: "${LINT}", position: "1 of 1" };
    const answer = await run(step, () => "answered", () => ({ kind: "no-outcome", reason: "cancelled" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    console.log(JSON.stringify({ answer, refused }));
    process.exit(0);`;

  async function followedBy(reader: "open" | "gone") {
    const child = spawn("bun", ["-e", SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    if (reader === "gone") {
      child.stderr.destroy();
      await once(child.stderr, "close");
    }
    child.stdin.write("go\n");
    const [status] = await once(child, "close");
    return { status, stdout, stderr };
  }

  it("takes one line per event, with the real time", async () => {
    const before = Date.now();
    const { status, stdout, stderr } = await followedBy("open");
    expect({ status, stdout }).toEqual({ status: 0, stdout: '{"answer":"answered","refused":0}\n' });
    const told = stderr.trimEnd().split("\n").map((line) => JSON.parse(line) as { kind: string; at: string });
    expect(told.map(({ kind }) => kind)).toEqual(["wave-suite-check-started", "wave-suite-check-ended"]);
    expect(told.every(({ at }) => Date.parse(at) >= before && Date.parse(at) <= Date.now())).toBe(true);
  });

  it("changes nothing when its reader is gone", async () => {
    const { status, stdout } = await followedBy("gone");
    expect({ status, stdout }).toEqual({ status: 0, stdout: '{"answer":"answered","refused":2}\n' });
  });
});
