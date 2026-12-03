/**
 * The Reservation Liveness shell (ADR-0123) on its degraded paths: whatever it
 * cannot read is either an observation it cannot take (`unavailable`, holding
 * every reservation) or evidence it cannot judge (`unjudgeable`, holding every
 * unclaimed one). Nothing it fails to read is dropped.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { observeGraphAgents, type GraphAgentPorts } from "../src/graph-agent-observation";
import type { AgentEvidenceObservers } from "../src/machine";
import type { HostProcessObservation, TranscriptObservation } from "../src/core/roster-liveness";
import type { TaskGraphImplementationSidecars } from "../src/implementation-attempt-sidecar";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";
import { FIXTURE_AGENT, FIXTURE_SESSION } from "./fixtures/graph-agents";

const NOW = Date.parse("2026-11-30T09:00:00.000Z");
const ACTIVE_TRANSCRIPT: AgentEvidenceObservers = Object.freeze({
  transcript: (): TranscriptObservation => ({ kind: "present", lastRecord: "other", idleMs: 5_000 }),
  host: (): HostProcessObservation => ({ kind: "running" }),
});
const listing = (unplaceable: TaskGraphImplementationSidecars["unplaceable"]) =>
  (): TaskGraphImplementationSidecars => ({ sidecars: [], unplaceable });
const KEYED_LEAF = `${FIXTURE_SESSION}.${Buffer.from(FIXTURE_AGENT, "utf8").toString("hex")}.implementation-attempt.json`;

describe("observeGraphAgents — degraded paths", () => {
  const saved = process.env.LOOM_SUBAGENT_DIR;
  let root: string;
  let subagents: string;
  let statePath: string;

  beforeEach(() => {
    root = canonicalTempDir("loom-graph-agents-");
    subagents = join(root, "subagents");
    statePath = join(root, "project", ".claude", "state", "active_task_graph.json");
    mkdirSync(subagents, { recursive: true });
    mkdirSync(join(root, "project", ".claude", "state"), { recursive: true });
    writeFileSync(statePath, "{}");
    process.env.LOOM_SUBAGENT_DIR = subagents;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.LOOM_SUBAGENT_DIR;
    else process.env.LOOM_SUBAGENT_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  });

  const observe = (ports: Partial<GraphAgentPorts>) => observeGraphAgents(statePath, NOW, { observers: ACTIVE_TRANSCRIPT, ...ports });

  it("cannot observe the graph when the sidecar listing throws, and says why", () => {
    const observed = observe({ listSidecars: () => { throw new Error("EIO: i/o error"); } });
    expect(observed).toEqual({ kind: "unavailable", reason: "cannot list implementation sidecars: EIO: i/o error" });
  });

  it("passes an unavailable roster observation through, judging no sidecar", () => {
    let listed = false;
    const observed = observe({
      observeRosters: () => ({ kind: "unavailable", reason: "cannot read /x (EACCES)" }),
      listSidecars: () => {
        listed = true;
        return { sidecars: [], unplaceable: [] };
      },
    });
    expect(observed).toEqual({ kind: "unavailable", reason: "cannot read /x (EACCES)" });
    expect(listed).toBe(false);
  });

  it("reports the keyed agent of an unreadable sidecar as an unattributed agent, judged by its own evidence", () => {
    const observed = observe({ listSidecars: listing([{ leaf: KEYED_LEAF, cause: { kind: "malformed-json", detail: "Unexpected end" } }]) });
    expect(observed).toEqual({
      kind: "observed",
      observedAtMs: NOW,
      graph: {
        agents: [{
          sessionId: FIXTURE_SESSION, agentId: FIXTURE_AGENT, agentType: null,
          liveness: { kind: "live", evidence: { kind: "transcript-active", idleMs: 5_000 } },
        }],
        claims: [],
        unjudgeable: [],
      },
    });
  });

  it("never drops a sidecar whose key does not parse: it is evidence that cannot be judged", () => {
    const leaf = "not-a-session.zz.implementation-attempt.json";
    const observed = observe({ listSidecars: listing([{ leaf, cause: { kind: "invalid-key" } }]) });
    expect(observed).toEqual({
      kind: "observed",
      observedAtMs: NOW,
      graph: {
        agents: [],
        claims: [],
        unjudgeable: [{ kind: "sidecar", path: join(subagents, leaf), reason: `implementation sidecar ${leaf} has no valid session/agent key` }],
      },
    });
  });

  it("carries an unjudgeable roster of the graph through, beside the sidecars", () => {
    const observed = observe({
      observeRosters: () => ({ kind: "observed", agents: [], unjudgeable: [{ kind: "roster", path: "/r.active", reason: "ELOOP" }] }),
      listSidecars: listing([]),
    });
    expect(observed).toEqual({
      kind: "observed",
      observedAtMs: NOW,
      graph: { agents: [], claims: [], unjudgeable: [{ kind: "roster", path: "/r.active", reason: "ELOOP" }] },
    });
  });
});
