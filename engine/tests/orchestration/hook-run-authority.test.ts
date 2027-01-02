import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseRequestId } from "../../src/core/orchestration-contract";
import { agyRunContext, recordAgySpawnCorrelator, resolveAgyStopRun } from "../../src/orchestration/agy-run-authority";
import { parseRunDirectoryIdentity } from "../../src/orchestration/run-directory-handle";
import { registerSessionRunBinding, type SessionRunBinding } from "../../src/orchestration/session-run-bindings";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { catalogAuthority } from "../fixtures/reviewer-request";
import { stageReviewRequestRun } from "../fixtures/spawn-marker-fixtures";

const cleanup: string[] = [];

function tempDir(): string {
  const dir = canonicalTempDir("loom-hook-run-authority-");
  cleanup.push(dir);
  return dir;
}

function mustRequestId(raw: string) {
  const parsed = parseRequestId(raw);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
}

function mustBinding(runsRoot: string, runDirectory: string, requestIds: readonly string[]): SessionRunBinding {
  const identity = parseRunDirectoryIdentity(runsRoot, runDirectory);
  if (!identity.ok) throw new Error(identity.error.message);
  return {
    ...identity.value,
    requestIds: requestIds.map(mustRequestId),
    resultDigest: null,
  };
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("hook-run-authority stop correlation across session bindings", () => {
  it("skips a deleted historical bound run directory and correlates against the live bound run", async () => {
    const base = tempDir();
    const bindingsDir = join(base, "subagents");
    const runsRoot = join(base, "runs");
    mkdirSync(bindingsDir, { recursive: true });
    mkdirSync(runsRoot, { recursive: true });

    const sessionId = "11111111-2222-4333-8444-555555555555";
    const childId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const goneDir = join(runsRoot, "run.deleted");
    mkdirSync(goneDir, { recursive: true });
    const regGone = await registerSessionRunBinding(
      bindingsDir,
      sessionId,
      mustBinding(runsRoot, goneDir, ["request:deleted:1"]),
      "agy",
    );
    expect(regGone.ok).toBe(true);
    rmSync(goneDir, { recursive: true, force: true });

    const authority = catalogAuthority({
      role: "review-verifier-agent",
      program: "refutation-panel",
      requestId: "request:live:1",
      runId: "run.live",
    });
    const { run } = await stageReviewRequestRun(runsRoot, "run.live", [authority]);
    const regLive = await registerSessionRunBinding(
      bindingsDir,
      sessionId,
      mustBinding(run.runsRoot, run.runDirectory, [authority.requestId]),
      "agy",
    );
    expect(regLive.ok).toBe(true);

    const recorded = await recordAgySpawnCorrelator(run, {
      identity: { requestId: authority.requestId, contextDigest: authority.contextDigest },
      role: authority.role,
      nativeId: childId,
    });
    expect(recorded.ok).toBe(true);

    const resolved = resolveAgyStopRun(
      agyRunContext(sessionId, {}, bindingsDir),
      childId,
      () => ({ ok: true, value: null }),
    );
    expect(resolved).toEqual({
      ok: true,
      value: {
        kind: "bound",
        run: { runsRoot: run.runsRoot, runDirectory: run.runDirectory },
      },
    });
  });
});
