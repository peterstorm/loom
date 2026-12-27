/** Following a suite writes to stderr and never changes what the suite answers (loom#257). */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { engineCheckResult, parseCompletionCheckId, type CompletionCheckId } from "../../../src/core/completion-suite";
import { authorizeWaveCompletionSuite } from "../../../src/core/verification-manifest";
import { followSuite, type SuiteFollowerPorts } from "../../../src/handlers/helpers/wave-suite-follower";
import { digest } from "../../fixtures/acceptance-fixtures";
import { frozenDocument } from "../../fixtures/manifest-documents";
import { value } from "../../fixtures/parse-result";
import { activeWaveGateFixture } from "../../fixtures/task-lifecycle";

const LINT = "loom:full-tier-lint";
const lintId = (): CompletionCheckId => value(parseCompletionCheckId(LINT));

function followed(ports: SuiteFollowerPorts) {
  const active = activeWaveGateFixture({ runId: "run.gate", wave: 1, authorityDigest: digest("a") });
  return followSuite(value(authorizeWaveCompletionSuite(frozenDocument({}), active, digest("b"), null, [])), ports);
}

describe("following a check", () => {
  it("answers what the check answered, though no line can be written", async () => {
    const attempts: string[] = [];
    const { run } = followed({ now: () => 0, writeLine: (line) => { attempts.push(line); throw new Error("EPIPE"); } });
    const answer = { exitCode: 1 as const };
    expect(await run(lintId(), () => answer, ({ exitCode }) => engineCheckResult(lintId(), exitCode).outcome)).toBe(answer);
    expect(attempts).toHaveLength(2);
  });

  it("leaves a check's own fault to the suite, after telling only that it started", async () => {
    const lines: string[] = [];
    const { run } = followed({ now: () => 0, writeLine: (line) => { lines.push(line); } });
    await expect(run(lintId(), () => Promise.reject(new Error("the check broke")), () => ({ kind: "no-outcome", reason: "never" })))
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
    const { run } = followSuite({ runId: "run.gate", checks: [{ kind: "engine-full-tier-lint", checkId: "${LINT}" }] }, { ...STDERR_FOLLOWER, writeLine });
    const answer = await run("${LINT}", () => "answered", () => ({ kind: "no-outcome", reason: "none" }));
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
