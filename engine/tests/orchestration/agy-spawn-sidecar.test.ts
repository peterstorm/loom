import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agySpawnSidecarPath,
  markAgyStartReady,
  MAX_AGY_SIDECAR_BYTES,
  readAgySpawnSidecar,
  recordAgyStartError,
  removeAgySpawnSidecar,
  waitForAgySpawnSidecar,
  writeAgySpawnSidecar,
  type AgySpawnSidecar,
} from "../../src/orchestration/agy-spawn-sidecar";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const ROOT_ID = "11111111-2222-4333-8444-555555555555";
const CHILD_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const makeSidecar = (overrides: Partial<AgySpawnSidecar> = {}): AgySpawnSidecar => ({
  schemaVersion: 1,
  rootConversationId: ROOT_ID,
  childConversationId: CHILD_ID,
  agentType: "code-reviewer",
  isLoomAgent: true,
  prompt: "review this",
  model: "Gemini Carbon (High)",
  workspace: null,
  createdAtMs: 1_700_000_000_000,
  startState: "pending",
  startError: null,
  ...overrides,
});

describe("agy-spawn-sidecar", () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = canonicalTempDir("loom-agy-sidecar-");
    dir = join(root, "subagents");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("round-trips a valid sidecar, updates startError, and removes cleanly", () => {
    const sidecar = makeSidecar();
    const written = writeAgySpawnSidecar(sidecar, dir);
    expect(written.ok).toBe(true);

    const loaded = readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir);
    expect(loaded).toEqual({ kind: "found", sidecar });

    expect(markAgyStartReady(sidecar, dir).ok).toBe(true);
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir)).toEqual({
      kind: "found",
      sidecar: { ...sidecar, startState: "ready", startError: null },
    });

    const updated = recordAgyStartError(sidecar, "worktree prep failed", dir);
    expect(updated.ok).toBe(true);
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir)).toEqual({
      kind: "found",
      sidecar: { ...sidecar, startState: "failed", startError: "worktree prep failed" },
    });

    removeAgySpawnSidecar(ROOT_ID, CHILD_ID, dir);
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir)).toEqual({ kind: "absent" });
    // Second removal is an idempotent no-op.
    removeAgySpawnSidecar(ROOT_ID, CHILD_ID, dir);
  });

  it("handles a symlinked base directory (macOS /tmp compatibility) while refusing leaf symlinks", () => {
    const realDir = join(root, "real-subagents");
    mkdirSync(realDir, { recursive: true });
    const linkBase = join(root, "link-subagents");
    symlinkSync(realDir, linkBase);

    expect(writeAgySpawnSidecar(makeSidecar(), linkBase).ok).toBe(true);
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, linkBase).kind).toBe("found");

    // Leaf symlink inside the directory fails closed.
    const leaf = agySpawnSidecarPath(ROOT_ID, "other-child", realDir);
    const target = join(root, "outside.json");
    writeFileSync(target, JSON.stringify(makeSidecar({ childConversationId: "other-child" })), "utf8");
    symlinkSync(target, leaf);
    const lookup = readAgySpawnSidecar(ROOT_ID, "other-child", realDir);
    expect(lookup.kind).toBe("unreadable");
  });

  it("fails closed on corrupt JSON, identity mismatch, unknown Loom agent, non-finite timestamp, and oversize sidecars", () => {
    mkdirSync(dir, { recursive: true });
    const leaf = agySpawnSidecarPath(ROOT_ID, CHILD_ID, dir);

    writeFileSync(leaf, "{bad json", "utf8");
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir)).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("invalid JSON") });

    writeFileSync(leaf, JSON.stringify(makeSidecar({ rootConversationId: "different-root" })), "utf8");
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir)).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("identity mismatch") });

    writeFileSync(leaf, JSON.stringify(makeSidecar({ agentType: "not-a-loom-agent", isLoomAgent: true })), "utf8");
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir)).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("unknown Loom agent") });

    writeFileSync(leaf, JSON.stringify({ ...makeSidecar(), startState: "bogus" }), "utf8");
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir)).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("field contract") });

    // Non-Loom custom agent is permitted when isLoomAgent: false.
    writeFileSync(leaf, JSON.stringify(makeSidecar({ agentType: "research", isLoomAgent: false })), "utf8");
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir).kind).toBe("found");

    // Oversize file rejected.
    writeFileSync(leaf, " ".repeat(MAX_AGY_SIDECAR_BYTES + 16), "utf8");
    expect(readAgySpawnSidecar(ROOT_ID, CHILD_ID, dir).kind).toBe("unreadable");
  });

  it("waitForAgySpawnSidecar resolves once published and returns absent on timeout", async () => {
    expect(await waitForAgySpawnSidecar(ROOT_ID, CHILD_ID, dir, 40, 10)).toEqual({ kind: "absent" });
    setTimeout(() => {
      writeAgySpawnSidecar(makeSidecar(), dir);
    }, 30);
    const waited = await waitForAgySpawnSidecar(ROOT_ID, CHILD_ID, dir, 500, 10);
    expect(waited.kind).toBe("found");
    expect(existsSync(agySpawnSidecarPath(ROOT_ID, CHILD_ID, dir))).toBe(true);
  });
});
