/** The Attempt Backend in a real Run Directory (ADR-0195): one record per child, read through the child the attempt records. */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { attemptBackendPath, serializeAttemptBackend, type AttemptBackend } from "../../src/core/attempt-backend";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { parseAttemptSpawn, type AttemptSpawn } from "../../src/core/request-attempt";
import { readAttemptBackend, recordAttemptBackend } from "../../src/orchestration/attempt-backend-store";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const child = (nativeId: string): AttemptSpawn => {
  const parsed = parseAttemptSpawn("pi", nativeId);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};
const [ONE, TWO] = [child("roster-1"), child("roster-2")];
const SONNET: AttemptBackend = { kind: "known", model: { provider: "claude", model: "sonnet" } };
const GEMINI: AttemptBackend = { kind: "known", model: { provider: "agy", model: "gemini" } };

type Run = Readonly<{ handle: RunDirHandle; request: AgentRequestAuthority; record: (spawn: AttemptSpawn) => string }>;

async function reservedRun(): Promise<Run> {
  const runsRoot = canonicalTempDir("loom-attempt-backend-");
  cleanup.push(runsRoot);
  const directory = join(runsRoot, "run.backend");
  mkdirSync(directory);
  const opened = createRunDirectory(runsRoot, directory);
  if (!opened.ok) throw new Error(opened.error.message);
  const request = agentRequestAuthority("run.backend");
  expect((await opened.value.reserveRequest(request)).ok).toBe(true);
  return { handle: opened.value, request, record: (spawn) => join(directory, "artifacts", attemptBackendPath(request, spawn)) };
}

const claim = async ({ handle, request }: Run, { harness, nativeId }: AttemptSpawn): Promise<boolean> =>
  (await handle.recordHarnessCorrelator({ schemaVersion: 1, harness, nativeId, requestId: request.requestId, role: request.role, attempt: request.attempt })).ok;

describe("the backend a run keeps of an attempt", () => {
  it("says nothing of an attempt nobody took, or whose child predates the record", async () => {
    const run = await reservedRun();
    expect(readAttemptBackend(run.handle, run.request)).toBeNull();
    expect(await claim(run, ONE)).toBe(true);
    expect(readAttemptBackend(run.handle, run.request)).toBeNull();
  });

  it("keeps the first record of a child, also when its result is delivered again", async () => {
    const run = await reservedRun();
    expect(await claim(run, ONE)).toBe(true);
    expect(await recordAttemptBackend(run.handle, run.request, ONE, SONNET)).toBeNull();
    expect(await recordAttemptBackend(run.handle, run.request, ONE, GEMINI)).toBeNull();
    expect(readAttemptBackend(run.handle, run.request)).toEqual(SONNET);
  });

  it("credits the child that holds the attempt, not the one that withdrew from it", async () => {
    const run = await reservedRun();
    expect(await claim(run, ONE)).toBe(true);
    expect(await recordAttemptBackend(run.handle, run.request, ONE, SONNET)).toBeNull();
    expect((await run.handle.withdrawAttemptClaim(run.request, ONE)).ok).toBe(true);
    expect(await claim(run, TWO)).toBe(true);
    expect(readAttemptBackend(run.handle, run.request)).toBeNull();
    expect(await recordAttemptBackend(run.handle, run.request, TWO, GEMINI)).toBeNull();
    expect(readAttemptBackend(run.handle, run.request)).toEqual(GEMINI);
  });

  it("names why a record cannot be read, instead of passing it off as none", async () => {
    const run = await reservedRun();
    expect(await claim(run, ONE)).toBe(true);
    const path = run.record(ONE);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{torn");
    expect(readAttemptBackend(run.handle, run.request)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("unreadable") });
    writeFileSync(path, "{}");
    expect(readAttemptBackend(run.handle, run.request)).toEqual({ kind: "unknown", reason: "the record of its backend is malformed" });
    const garbled = Buffer.from(serializeAttemptBackend(run.request, ONE, { kind: "unknown", reason: "?" }));
    garbled[garbled.lastIndexOf("?")] = 0xff;
    writeFileSync(path, garbled);
    expect(readAttemptBackend(run.handle, run.request)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("unreadable") });
    writeFileSync(path, " ".repeat(20_000));
    expect(readAttemptBackend(run.handle, run.request)?.kind).toBe("unknown");
    expect(await recordAttemptBackend(run.handle, run.request, ONE, SONNET)).toEqual(expect.any(String));
  });

  it.skipIf(process.getuid?.() === 0)("returns the problem when the record cannot be written", async () => {
    const run = await reservedRun();
    const artifacts = join(run.handle.runDirectory, "artifacts");
    if (!existsSync(artifacts)) mkdirSync(artifacts);
    chmodSync(artifacts, 0o500);
    try {
      expect(await recordAttemptBackend(run.handle, run.request, ONE, SONNET)).toEqual(expect.any(String));
    } finally {
      chmodSync(artifacts, 0o700);
    }
  });

  it("says why an attempt cannot be read", async () => {
    const { handle, request } = await reservedRun();
    const unreadable = { ok: false, error: { kind: "invalid-run-directory", field: "requests", message: "the claim is torn" } } as const;
    expect(readAttemptBackend({ readArtifactBytes: handle.readArtifactBytes, readRequestAttempt: () => unreadable }, request))
      .toEqual({ kind: "unknown", reason: "the claim is torn" });
  });

  it("writes one small JSON document", async () => {
    const run = await reservedRun();
    expect(await recordAttemptBackend(run.handle, run.request, ONE, SONNET)).toBeNull();
    expect(JSON.parse(readFileSync(run.record(ONE), "utf8"))).toEqual({
      schemaVersion: 1, kind: "attempt-backend", requestId: run.request.requestId, harness: "pi", nativeId: "roster-1", backend: SONNET,
    });
  });
});
