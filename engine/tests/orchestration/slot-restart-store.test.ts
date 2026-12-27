/** The restarts a run records (ADR-0204): in order, immutable, bounded, and never guessed at. */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mintAgentRosterSlot } from "../../src/core/orchestration-contract";
import { restartedSlotIdentities, slotRestartRecord, type SlotRestart } from "../../src/core/standalone-slot-restart";
import { createRunDirectory } from "../../src/orchestration/run-directory-handle";
import { readSlotRestarts, recordSlotRestart } from "../../src/orchestration/slot-restart-store";
import { agentRequestIdentity } from "../fixtures/agent-request-identity";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { value } from "../fixtures/parse-result";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const restartOf = (name: string): SlotRestart => {
  const slot = { runId: "run.restarts", slotId: `slot:${name}` };
  const replaced = value(mintAgentRosterSlot(agentRequestIdentity("code-reviewer", 1, slot), agentRequestIdentity("code-reviewer", 2, slot)));
  return slotRestartRecord(replaced, value(mintAgentRosterSlot(...value(restartedSlotIdentities(replaced, ["a".repeat(64), "b".repeat(64)])))));
};

type Handle = Parameters<typeof recordSlotRestart>[0];
/** A run whose artifacts are `files`; it answers what `overrides` says instead. */
const fakeRun = (files: Map<string, Uint8Array>, overrides: Partial<Handle> = {}): Handle => ({
  readArtifactBytes: (path) => ({ ok: true, value: files.get(String(path)) ?? null }),
  publishArtifactSet: async (staged) => {
    for (const { relativePath, bytes } of staged) files.set(String(relativePath), Uint8Array.from(bytes));
    return { ok: true, value: [] };
  },
  ...overrides,
});

describe("the restarts a run records", () => {
  it("are read back first to last from a real Run Directory", async () => {
    const runsRoot = canonicalTempDir("loom-slot-restarts-");
    cleanup.push(runsRoot);
    mkdirSync(join(runsRoot, "run.restarts"));
    const handle = value(createRunDirectory(runsRoot, join(runsRoot, "run.restarts")));
    expect(value(readSlotRestarts(handle))).toEqual([]);
    expect(await recordSlotRestart(handle, restartOf("b"))).toBeNull();
    expect(await recordSlotRestart(handle, restartOf("a"))).toBeNull();
    expect(value(readSlotRestarts(handle))).toEqual([restartOf("b"), restartOf("a")]);
  });

  it("are at most 32 for one run", async () => {
    const files = new Map<string, Uint8Array>();
    const handle = fakeRun(files);
    for (let recorded = 0; recorded < 32; recorded += 1) expect(await recordSlotRestart(handle, restartOf("a"))).toBeNull();
    expect(await recordSlotRestart(handle, restartOf("a"))).toBe("this run has restarted 32 slots, the most one run allows; start a new review");
    expect(files.size).toBe(32);
    expect(value(readSlotRestarts(handle))).toHaveLength(32);
  });

  it.each([
    ["bytes that are not UTF-8", Uint8Array.of(0xff)],
    ["bytes that are not JSON", Buffer.from("{")],
    ["a record of another kind", Buffer.from("{}")],
  ])("are refused with the record's name for %s, by a read and by the next record", async (_label, bytes) => {
    const handle = fakeRun(new Map([["slot-restarts/1.json", Uint8Array.from(bytes)]]));
    expect(readSlotRestarts(handle)).toEqual({ ok: false, error: expect.stringMatching(/^slot-restarts\/1\.json is unreadable: ./u) });
    expect(await recordSlotRestart(handle, restartOf("a"))).toMatch(/^slot-restarts\/1\.json is unreadable: ./u);
  });

  it("are refused when the run cannot read or keep a record", async () => {
    const refused = { ok: false as const, error: { kind: "invalid-run-directory" as const, field: "artifacts", message: "no space left" } };
    expect(readSlotRestarts(fakeRun(new Map(), { readArtifactBytes: () => refused }))).toEqual({ ok: false, error: "slot-restarts/1.json is unreadable: no space left" });
    expect(await recordSlotRestart(fakeRun(new Map(), { publishArtifactSet: async () => refused }), restartOf("a"))).toBe("no space left");
  });
});
