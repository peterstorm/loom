import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engineRevisionOf } from "../src/core/engine-revision-pin";
import {
  drainStopCheckNotes,
  engineRevisionRefusalNotePath,
  publishEngineRevisionRefusalNote,
  publishPhaseRefusalNote,
  publishStopCheckNote,
  stopCheckNotePath,
} from "../src/stop-check-note-sidecar";
import type { Phase } from "../src/core/phases";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const directory = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "loom-stop-check-notes-"));
  dirs.push(dir);
  return dir;
};

describe("stop-check note sidecars", () => {
  it("delivers each published note once, to its own session only, and leaves nothing behind", () => {
    const dir = directory();
    expect(publishStopCheckNote("session-a", "agent-1", { taskId: "T2", message: "timed out" }, dir)).toEqual({ ok: true });
    expect(publishStopCheckNote("session-a", "agent-2", { taskId: "T3", message: "lock held" }, dir)).toEqual({ ok: true });
    expect(publishStopCheckNote("session-b", "agent-9", { taskId: "T9", message: "budget exhausted" }, dir)).toEqual({ ok: true });

    expect(drainStopCheckNotes("session-a", dir)).toEqual({
      notes: [{ taskId: "T2", message: "timed out" }, { taskId: "T3", message: "lock held" }],
      refusals: [],
      phaseRefusals: [],
      faults: [],
    });
    expect(drainStopCheckNotes("session-a", dir)).toEqual({ notes: [], refusals: [], phaseRefusals: [], faults: [] });
    expect(readdirSync(dir)).toEqual([`session-b.agent-9.stop-check-note.json`]);
    expect(drainStopCheckNotes("session-b", dir).notes).toEqual([{ taskId: "T9", message: "budget exhausted" }]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a later stop of the same agent replaces its note", () => {
    const dir = directory();
    publishStopCheckNote("s", "a", { taskId: "T2", message: "first" }, dir);
    publishStopCheckNote("s", "a", { taskId: "T2", message: "second" }, dir);
    expect(drainStopCheckNotes("s", dir).notes).toEqual([{ taskId: "T2", message: "second" }]);
  });

  it("a session id that prefixes another's never drains the other's notes", () => {
    const dir = directory();
    publishStopCheckNote("abc.def", "agent", { taskId: "T1", message: "other" }, dir);
    publishStopCheckNote("abc", "agent.x", { taskId: "T2", message: "mine" }, dir);
    expect(drainStopCheckNotes("abc", dir).notes).toEqual([{ taskId: "T2", message: "mine" }]);
    expect(drainStopCheckNotes("abc.def", dir).notes).toEqual([{ taskId: "T1", message: "other" }]);
  });

  it("reports an unreadable sidecar as a fault once, and removes it", () => {
    const dir = directory();
    writeFileSync(stopCheckNotePath("s", "broken", dir), "{not json");
    writeFileSync(stopCheckNotePath("s", "shapeless", dir), JSON.stringify({ taskId: "T1" }));
    const drained = drainStopCheckNotes("s", dir);
    expect(drained.notes).toEqual([]);
    expect(drained.faults).toHaveLength(2);
    expect(drained.faults.join("\n")).toContain("holds no stop-check note");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("drains an engine-revision refusal note (loom#245) beside the stop-check notes, each by its own shape", () => {
    const dir = directory();
    const refusal = {
      kind: "engine-revision-refused" as const,
      hook: "subagent-stop/dispatch",
      agentId: "agent-1",
      statePath: "/work/repo/.claude/state/active_task_graph.json",
      mismatch: { pinned: engineRevisionOf(`sha256:${"a".repeat(64)}`), running: engineRevisionOf(`sha256:${"b".repeat(64)}`) },
      pinnedEngine: { kind: "store-off" as const },
    };
    publishStopCheckNote("s", "agent-1", { taskId: "T2", message: "timed out" }, dir);
    expect(publishEngineRevisionRefusalNote("s", refusal, dir)).toEqual({ ok: true });
    expect(readdirSync(dir).sort()).toEqual([
      "s.agent-1.stop-check-note.json",
      "s.engine-revision.agent-agent-1.stop-check-note.json",
    ]);
    expect(engineRevisionRefusalNotePath("s", null, dir)).toBe(join(dir, "s.engine-revision.orchestrator.stop-check-note.json"));
    expect(drainStopCheckNotes("s", dir))
      .toEqual({ notes: [{ taskId: "T2", message: "timed out" }], refusals: [refusal], phaseRefusals: [], faults: [] });
  });

  it("keeps the latest refused end of each phase (ADR-0202), and names a malformed one as a fault", () => {
    const dir = directory();
    const refused = (phase: Phase, message: string) => ({ kind: "phase-refused", phase, message }) as const;
    expect(publishPhaseRefusalNote("s", refused("architecture", "first"), dir)).toEqual({ ok: true });
    publishPhaseRefusalNote("s", refused("architecture", "second"), dir);
    publishPhaseRefusalNote("s", refused("specify", "no glossary"), dir);
    writeFileSync(stopCheckNotePath("s", "z", dir), JSON.stringify({ kind: "phase-refused", phase: "design", message: "m" }));
    const drained = drainStopCheckNotes("s", dir);
    expect(drained).toMatchObject({ notes: [], refusals: [], phaseRefusals: [refused("architecture", "second"), refused("specify", "no glossary")] });
    expect(drained.faults).toEqual([expect.stringContaining("holds no stop-check note")]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never lets an Agent's stop-check note and a refusal note share a sidecar, whatever the Agent is called", () => {
    const dir = directory();
    for (const agentId of ["engine-revision-agent-1", "engine-revision.orchestrator", "orchestrator", "agent-orchestrator"]) {
      expect(stopCheckNotePath("s", agentId, dir)).not.toBe(engineRevisionRefusalNotePath("s", agentId, dir));
      expect(stopCheckNotePath("s", agentId, dir)).not.toBe(engineRevisionRefusalNotePath("s", null, dir));
    }
    expect(engineRevisionRefusalNotePath("s", "orchestrator", dir)).not.toBe(engineRevisionRefusalNotePath("s", null, dir));
  });

  it("tags each note it writes, and reads a sidecar written before the tag as a stop-check note", () => {
    const dir = directory();
    publishStopCheckNote("s", "tagged", { taskId: "T1", message: "now" }, dir);
    expect(JSON.parse(readFileSync(stopCheckNotePath("s", "tagged", dir), "utf8"))).toEqual({ kind: "stop-check", taskId: "T1", message: "now" });
    writeFileSync(stopCheckNotePath("s", "untagged", dir), JSON.stringify({ taskId: "T2", message: "before the tag" }));
    expect(drainStopCheckNotes("s", dir)).toEqual({
      notes: [{ taskId: "T1", message: "now" }, { taskId: "T2", message: "before the tag" }], refusals: [], phaseRefusals: [], faults: [],
    });
  });

  it("names a sidecar of a kind it does not know, or a refusal note naming one revision twice, as a fault", () => {
    const dir = directory();
    writeFileSync(stopCheckNotePath("s", "future", dir), JSON.stringify({ kind: "a-later-note", taskId: "T1", message: "m" }));
    const same = engineRevisionOf(`sha256:${"a".repeat(64)}`);
    writeFileSync(engineRevisionRefusalNotePath("s", "agent-1", dir), JSON.stringify({
      kind: "engine-revision-refused", hook: "h/x", agentId: "agent-1", statePath: "/g",
      mismatch: { pinned: same, running: same }, pinnedEngine: { kind: "store-off" },
    }));
    const drained = drainStopCheckNotes("s", dir);
    expect(drained).toMatchObject({ notes: [], refusals: [] });
    expect(drained.faults).toHaveLength(2);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a missing directory drains nothing; an unwritable one refuses the publish with its reason", () => {
    expect(drainStopCheckNotes("s", join(directory(), "absent"))).toEqual({ notes: [], refusals: [], phaseRefusals: [], faults: [] });
    const locked = directory();
    chmodSync(locked, 0o500);
    try {
      const published = publishStopCheckNote("s", "a", { taskId: "T1", message: "m" }, locked);
      if (process.getuid?.() !== 0) expect(published).toMatchObject({ ok: false, reason: expect.stringContaining(locked) });
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
