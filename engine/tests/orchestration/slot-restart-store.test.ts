/** The restarts a run records (ADR-0204): in order, immutable, bounded, and never guessed at. */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mintAgentRosterSlot } from "../../src/core/orchestration-contract";
import type { SlotRestart } from "../../src/core/standalone-slot-restart";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { readSlotRestarts, recordSlotRestart } from "../../src/orchestration/slot-restart-store";
import { agentRequestIdentity } from "../fixtures/agent-request-identity";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { value } from "../fixtures/parse-result";
import { restartedOver } from "../fixtures/slot-restart";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const restartOf = (name: string): SlotRestart => {
  const slot = { runId: "run.restarts", slotId: `slot:${name}` };
  return restartedOver(
    value(mintAgentRosterSlot(agentRequestIdentity("code-reviewer", 1, slot), agentRequestIdentity("code-reviewer", 2, slot))),
    ["a".repeat(64), "b".repeat(64)],
  );
};

type Handle = Pick<RunDirHandle, "readArtifactBytes" | "publishArtifactSet">;
const refused = (message: string) => ({ ok: false as const, error: { kind: "invalid-run-directory" as const, field: "artifacts", message } });

/** A run whose artifacts are `files`, none of which ever changes; it answers what `overrides` says instead. */
const fakeRun = (files: Map<string, Uint8Array>, overrides: Partial<Handle> = {}): Handle => ({
  readArtifactBytes: (path) => ({ ok: true, value: files.get(String(path)) ?? null }),
  publishArtifactSet: async (staged) => {
    for (const { relativePath, bytes } of staged) {
      const path = String(relativePath);
      const kept = files.get(path);
      if (kept !== undefined && !Buffer.from(kept).equals(Buffer.from(bytes))) return refused(`${path} holds other bytes`);
      files.set(path, Uint8Array.from(bytes));
    }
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
    expect(await recordSlotRestart(handle, [], restartOf("b"))).toBeNull();
    expect(await recordSlotRestart(handle, value(readSlotRestarts(handle)), restartOf("a"))).toBeNull();
    expect(value(readSlotRestarts(handle))).toEqual([restartOf("b"), restartOf("a")]);
    expect((await recordSlotRestart(handle, [restartOf("b")], restartOf("c")))).toMatch(/\S/u);
    expect(value(readSlotRestarts(handle))).toEqual([restartOf("b"), restartOf("a")]);
  });

  it("are never written over when another was recorded since they were read", async () => {
    const files = new Map<string, Uint8Array>();
    expect(await recordSlotRestart(fakeRun(files), [], restartOf("a"))).toBeNull();
    expect(await recordSlotRestart(fakeRun(files), [], restartOf("b"))).toBe("slot-restarts/1.json holds other bytes");
    expect(value(readSlotRestarts(fakeRun(files)))).toEqual([restartOf("a")]);
  });

  it("are read up to the 32 one run may have", () => {
    const record = Buffer.from(JSON.stringify(restartOf("a")));
    const files = new Map(Array.from({ length: 33 }, (_, index) => [`slot-restarts/${index + 1}.json`, record] as const));
    expect(value(readSlotRestarts(fakeRun(files)))).toHaveLength(32);
  });

  it.each([
    ["bytes that are not UTF-8", Uint8Array.of(0xff)],
    ["bytes that are not JSON", Buffer.from("{")],
    ["a record of another kind", Buffer.from("{}")],
  ])("are refused with the record's name for %s", (_label, bytes) => {
    const handle = fakeRun(new Map([["slot-restarts/1.json", Uint8Array.from(bytes)]]));
    expect(readSlotRestarts(handle)).toEqual({ ok: false, error: expect.stringMatching(/^slot-restarts\/1\.json is unreadable: ./u) });
  });

  it("are refused when the run cannot read or keep a record", async () => {
    const full = refused("no space left");
    expect(readSlotRestarts(fakeRun(new Map(), { readArtifactBytes: () => full }))).toEqual({ ok: false, error: "slot-restarts/1.json is unreadable: no space left" });
    expect(await recordSlotRestart(fakeRun(new Map(), { publishArtifactSet: async () => full }), [], restartOf("a"))).toBe("no space left");
  });
});
