import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir, fakeResolvedBase } from "../fixtures/canonical-temp-dir";
import {
  activatePiChildWriteGrant,
  childAttemptAuthority,
  grantAttemptTree,
  grantCallerWriteMode,
  childBindingClaims,
  createPiChildWriteGrants,
  rejectedChildWriteGrantDebt,
  retainedChildWriteGrant,
  type ActiveChildWriteGrant,
  type PiChildWriteGrantPorts,
} from "../../../pi/child-write-grant";
import { injectPiWriteGrant, issuePiWriteGrant } from "../../../pi/write-grant";
import { remainingDurableClaims } from "../../../pi/spawn-claims";
import { type SessionTaskGraphPointerBinding } from "../../src/machine";
import type { AgentId } from "../../src/machine/evidence";
import { agentIdOf, sessionIdOf } from "../fixtures/machine-identities";

const agentId = agentIdOf("pi-grant-child-1");
const pointer = { directory: "/state", pointerName: "p", registryName: "r", target: "/graph.json" } as unknown as SessionTaskGraphPointerBinding;
const scope = { scopeDirs: [".claude/specs/x/"], grantCwd: fakeResolvedBase("/repo") } as const;
const active: ActiveChildWriteGrant = { ...scope, kind: "active", agentId, pointerBinding: pointer, work: { kind: "none" } };
const taskWork = (taskId: string, taskGraphPath: string) => ({ kind: "task", taskId, taskGraphPath }) as const;

/** What `binding` still owes once exactly the named releases succeeded, by the
 *  claims ledger's one remaining-debt rule over its claims. */
const retainedAfter = (binding: ActiveChildWriteGrant, rosterRemoved: boolean, pointerReleased: boolean) =>
  retainedChildWriteGrant(binding, remainingDurableClaims(childBindingClaims(binding), {
    revokedTokens: new Set<string>(),
    removedRosterIds: new Set<AgentId>(rosterRemoved && binding.agentId !== null ? [binding.agentId] : []),
    pointerReleased,
  }));

describe("childBindingClaims", () => {
  it("holds the binding's roster entry and pointer lease, and never a grant", () => {
    expect(childBindingClaims(active)).toEqual({ grants: [], roster: [{ rosterId: agentId }], pointer });
    expect(childBindingClaims({ kind: "pointer-cleanup-pending", agentId: null, pointerBinding: pointer }))
      .toEqual({ grants: [], roster: [], pointer });
    expect(childBindingClaims({ kind: "roster-cleanup-pending", agentId, pointerBinding: null }))
      .toEqual({ grants: [], roster: [{ rosterId: agentId }], pointer: null });
  });
});

describe("retainedChildWriteGrant", () => {
  it("retires a binding whose roster entry and pointer lease were both released", () => {
    expect(retainedAfter(active, true, true)).toBeNull();
  });

  it("keeps an untouched binding active, scope included", () => {
    expect(retainedAfter(active, false, false)).toEqual(active);
  });

  it("names only the roster entry when the pointer lease was released", () => {
    expect(retainedAfter(active, false, true)).toEqual({
      ...scope, kind: "roster-cleanup-pending", agentId, pointerBinding: null,
    });
  });

  it("names only the pointer lease when the roster entry was removed", () => {
    expect(retainedAfter(active, true, false)).toEqual({
      ...scope, kind: "pointer-cleanup-pending", agentId: null, pointerBinding: pointer,
    });
  });

  it("retires a pending variant once its last debt is released", () => {
    const rosterPending: ActiveChildWriteGrant = { kind: "roster-cleanup-pending", agentId, pointerBinding: null };
    expect(retainedAfter(rosterPending, true, false)).toBeNull();
    const pointerPending: ActiveChildWriteGrant = { kind: "pointer-cleanup-pending", agentId: null, pointerBinding: pointer };
    expect(retainedAfter(pointerPending, false, true)).toBeNull();
  });

  it("retains exactly the capabilities that were not released, never mutating the binding", () => {
    fc.assert(fc.property(fc.boolean(), fc.boolean(), (rosterRemoved, pointerReleased) => {
      const before = structuredClone(active);
      const retained = retainedAfter(active, rosterRemoved, pointerReleased);
      expect(active).toEqual(before);
      expect(retained?.agentId ?? null).toBe(rosterRemoved ? null : agentId);
      expect(retained?.pointerBinding ?? null).toBe(pointerReleased ? null : pointer);
    }));
  });
});

describe("rejectedChildWriteGrantDebt", () => {
  const sessionId = sessionIdOf("child-session");

  it("retains a partial roster entry as cleanup debt, keyed by its session, exactly when its removal failed", () => {
    fc.assert(fc.property(fc.boolean(), fc.array(fc.string(), { maxLength: 3 }), (partialMade, cleanupErrors) => {
      const debt = rejectedChildWriteGrantDebt(partialMade ? { sessionId, agentId } : null, cleanupErrors);
      expect(debt).toEqual(partialMade && cleanupErrors.length > 0
        ? { sessionId, grant: { kind: "roster-cleanup-pending", agentId, pointerBinding: null } }
        : null);
    }));
  });
});

describe("activatePiChildWriteGrant through in-memory registry and pointer ports", () => {
  let root: string;
  let priorSubagentDir: string | undefined;
  let cwd: string;
  let graph: string;

  beforeEach(() => {
    root = canonicalTempDir("loom-pi-child-write-grant-");
    priorSubagentDir = process.env.LOOM_SUBAGENT_DIR;
    process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
    cwd = join(root, "project");
    graph = join(cwd, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(cwd, ".claude", "state"), { recursive: true });
    writeFileSync(graph, "{}\n");
  });

  afterEach(() => {
    if (priorSubagentDir === undefined) delete process.env.LOOM_SUBAGENT_DIR;
    else process.env.LOOM_SUBAGENT_DIR = priorSubagentDir;
    rmSync(root, { recursive: true, force: true });
  });

  type Call = readonly [string, ...string[]];

  /** A plain in-memory registry/pointer adapter: records every call and
   *  fails the operations a test names. */
  const fakePorts = (failing: ReadonlySet<"markActive" | "removeActive" | "bindPointer"> = new Set()) => {
    const calls: Call[] = [];
    const stderr: string[] = [];
    const roster = new Set<string>();
    const ports: PiChildWriteGrantPorts = {
      markActive: async (session, agent) => {
        calls.push(["markActive", session, agent]);
        if (failing.has("markActive")) throw new Error("roster write unavailable");
        roster.add(agent);
      },
      removeActive: async (session, agent) => {
        calls.push(["removeActive", session, agent]);
        if (failing.has("removeActive")) throw new Error("roster removal unavailable");
        roster.delete(agent);
      },
      bindPointer: async (session, taskGraphPath) => {
        calls.push(["bindPointer", session, taskGraphPath]);
        if (failing.has("bindPointer")) throw new Error("pointer lease unavailable");
        return pointer;
      },
      writeStderr: (line) => { stderr.push(line); },
    };
    return { ports, calls, stderr, roster };
  };

  const childEvent = () => {
    const grant = issuePiWriteGrant({ agent: "code-implementer-agent", taskId: "T1", cwd, taskGraphPath: graph });
    return {
      prompt: injectPiWriteGrant("Task ID: T1 implement the thing", grant),
      systemPrompt: "<!-- LOOM_PI_AGENT_ID:code-implementer-agent -->",
    };
  };
  const ctx = (session = "child-session") => ({ cwd, sessionManager: { getSessionId: () => session } });

  it("binds the child's session: one roster entry, one pointer lease, an active scoped grant", async () => {
    const fake = fakePorts();
    const grants = createPiChildWriteGrants();
    expect(await activatePiChildWriteGrant(childEvent(), ctx(), grants, fake.ports)).toBeUndefined();
    expect(fake.calls.map(([name]) => name)).toEqual(["markActive", "bindPointer"]);
    expect(fake.calls[1]).toEqual(["bindPointer", "child-session", graph]);
    const granted = grants.active.get("child-session");
    expect(granted?.kind).toBe("active");
    expect(granted?.pointerBinding).toBe(pointer);
    // ADR-0085: an implementation grant keeps the Task and TaskGraph it was bound to.
    expect(granted).toMatchObject({ work: taskWork("T1", graph) });
    expect(fake.roster.size).toBe(1);
    expect(grants.rejectedSessions.size).toBe(0);
    expect(fake.stderr).toEqual(["loom(pi): activated child write grant for T1/child-session\n"]);
  });

  it.each([
    ["specify-agent", { phase: "specify", agent: "specify-agent" }],
    ["architecture-agent", { phase: "architecture", agent: "architecture-agent" }],
    // A panel's agent writes for a phase that another agent ends.
    ["arch-designer-agent", null],
  ])("remembers the phase %s ends, or that it ends none (ADR-0216)", async (agent, ends) => {
    const grants = createPiChildWriteGrants();
    const grant = issuePiWriteGrant({ agent, taskId: "phase:architecture", cwd, taskGraphPath: graph });
    await activatePiChildWriteGrant({
      prompt: injectPiWriteGrant("write the document", grant),
      systemPrompt: `<!-- LOOM_PI_AGENT_ID:${agent} -->`,
    }, ctx(), grants, fakePorts().ports);
    expect(grants.active.get("child-session"))
      .toMatchObject({ kind: "active", work: ends === null ? { kind: "none" } : { kind: "phase", ...ends, taskGraphPath: graph } });
  });

  it("rolls back the partial roster entry when the pointer bind fails, owing nothing", async () => {
    const fake = fakePorts(new Set(["bindPointer"]));
    const grants = createPiChildWriteGrants();
    const result = await activatePiChildWriteGrant(childEvent(), ctx(), grants, fake.ports);
    expect(result?.message?.customType).toBe("loom-write-grant-error");
    expect(String(result?.message?.content)).toContain("pointer lease unavailable");
    expect(String(result?.message?.content)).not.toContain("Cleanup failures");
    expect(fake.calls.map(([name]) => name)).toEqual(["markActive", "bindPointer", "removeActive"]);
    expect(fake.roster.size).toBe(0);
    expect(grants.active.has("child-session")).toBe(false);
    expect(grants.rejectedSessions.has("child-session")).toBe(true);
  });

  it("retains the partial roster entry as roster-cleanup-pending authority when its rollback fails", async () => {
    const fake = fakePorts(new Set(["bindPointer", "removeActive"]));
    const grants = createPiChildWriteGrants();
    const result = await activatePiChildWriteGrant(childEvent(), ctx(), grants, fake.ports);
    const granted = grants.active.get("child-session");
    expect(granted?.kind).toBe("roster-cleanup-pending");
    expect(granted?.pointerBinding).toBeNull();
    expect(fake.roster.size).toBe(1);
    expect(granted?.agentId).toBe([...fake.roster][0]);
    expect(String(result?.message?.content)).toContain("Cleanup failures: remove partial child roster entry");
    expect(fake.stderr.some((line) => line.startsWith("loom(pi): child write-grant cleanup failed:"))).toBe(true);
    expect(grants.rejectedSessions.has("child-session")).toBe(true);
  });

  it("makes no rollback attempt and owes nothing when the roster write itself fails", async () => {
    const fake = fakePorts(new Set(["markActive"]));
    const grants = createPiChildWriteGrants();
    const result = await activatePiChildWriteGrant(childEvent(), ctx(), grants, fake.ports);
    expect(result?.message?.content).toBe("loom(pi): child write grant rejected — edits and commands remain blocked: roster write unavailable");
    expect(childAttemptAuthority(grants, "child-session")).toEqual({ kind: "refused", reason: "roster write unavailable" });
    expect(fake.calls.map(([name]) => name)).toEqual(["markActive"]);
    expect(grants.active.size).toBe(0);
    expect(grants.rejectedSessions.has("child-session")).toBe(true);
  });

  it("records the rejection of a session whose id does not parse, under the id it has", async () => {
    const fake = fakePorts();
    const grants = createPiChildWriteGrants();
    await activatePiChildWriteGrant(childEvent(), ctx("../child"), grants, fake.ports);
    expect(fake.calls).toEqual([]);
    expect(childAttemptAuthority(grants, "../child")).toEqual({ kind: "refused", reason: "child session or grant agent identity is invalid" });
  });

  it("leaves a prompt without a grant marker untouched", async () => {
    const fake = fakePorts();
    const grants = createPiChildWriteGrants();
    expect(await activatePiChildWriteGrant({ prompt: "Task ID: T1", systemPrompt: "" }, ctx(), grants, fake.ports))
      .toBeUndefined();
    expect(fake.calls).toEqual([]);
    expect(grants.active.size + grants.rejectedSessions.size).toBe(0);
  });
});

describe("grantCallerWriteMode (ADR-0085)", () => {
  const asked: string[] = [];
  const modeOf = ((taskId: string, _source: unknown, label: string) => {
    asked.push(`${taskId}:${label}`);
    return { taskId, mode: { kind: "attesting" } };
  }) as unknown as Parameters<typeof grantCallerWriteMode>[1];

  it("reads the mode of an active implementation grant's Task from the TaskGraph it names", () => {
    const implementation: ActiveChildWriteGrant = { ...active, work: taskWork("T3", "/graph.json") };
    expect(grantCallerWriteMode(implementation, modeOf)).toEqual({ taskId: "T3", mode: { kind: "attesting" } });
    expect(asked).toEqual(["T3:write grant T3"]);
  });

  it("names no tree a child may write in once the TaskGraph of its Task is gone", () => {
    const taskGraphPath = "/no/such/active_task_graph.json";
    expect(grantAttemptTree({ ...active, work: taskWork("T3", taskGraphPath) }))
      .toEqual({ kind: "unresolved", reason: `the TaskGraph ${taskGraphPath} is gone` });
  });

  it("answers undefined for a phase grant, a cleanup-pending entry or no grant", () => {
    asked.length = 0;
    expect(grantCallerWriteMode(active, modeOf)).toBeUndefined();
    expect(grantCallerWriteMode({ kind: "roster-cleanup-pending", agentId, pointerBinding: null }, modeOf)).toBeUndefined();
    expect(grantCallerWriteMode(undefined, modeOf)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  describe("childAttemptAuthority (ADR-0221)", () => {
    const session = "child-session";
    const owing: ActiveChildWriteGrant = { kind: "roster-cleanup-pending", agentId, pointerBinding: null };
    const authorityWith = (grant: ActiveChildWriteGrant | null, rejected: boolean) => {
      const grants = createPiChildWriteGrants();
      if (grant !== null) grants.active.set(session, grant);
      if (rejected) grants.rejectedSessions.set(session, "spent");
      return childAttemptAuthority(grants, session, modeOf);
    };
    const implementation: ActiveChildWriteGrant = { ...active, work: taskWork("T3", "/graph.json") };

    it("answers the Task's write mode, and no attempt for a phase's grant or none", () => {
      expect(authorityWith(implementation, false)).toEqual({ kind: "implementation", caller: { taskId: "T3", mode: { kind: "attesting" } } });
      expect(authorityWith(active, false)).toEqual({ kind: "no-attempt" });
      expect(authorityWith(null, false)).toEqual({ kind: "no-attempt" });
    });

    it("answers refused, and why, for a rejected session, whatever entry it left", () => {
      for (const grant of [null, owing, active, implementation]) expect(authorityWith(grant, true)).toEqual({ kind: "refused", reason: "spent" });
    });

    it("does not take the cleanup an ended attempt still owes for a rejected grant", () => {
      for (const [rosterRemoved, pointerReleased] of [[false, true], [true, false]] as const) {
        const left = retainedAfter(implementation, rosterRemoved, pointerReleased);
        expect(left?.kind).toMatch(/-cleanup-pending$/u);
        expect(authorityWith(left, false)).toEqual({ kind: "no-attempt" });
      }
    });
  });
});
