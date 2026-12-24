/**
 * loom#301 and loom#227 end to end (ADR-0123): registration reclaims a held
 * implementation reservation only once the agent serving it is proven gone,
 * judged from that agent's own harness evidence, and every reclaim records
 * why, which `helper retro-facts` then shows.
 *
 * Before ADR-0123 one rule decided every reclaim: no subagent on any roster
 * bound to the graph and a reservation older than a fixed 10 minutes. It
 * reclaimed a live long-running agent whose roster did not serve the graph
 * scan, held an aborted agent's reservation while any sibling still ran,
 * never judged a Pi entry at all, and recorded `reservation-reclaimed` with no
 * reason, so the loom#301 retro had to guess at 13 reclaims.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerTaskExecutionBatch } from "../../src/handlers/task-execution";
import {
  observedByteScope,
  settleImplementationAttempt,
  type ImplementationAttemptAuthority,
} from "../../src/core/implementation-completion";
import { environmentFault, environmentFaultFix } from "../../src/core/attempt-fault";
import { derivePendingTaskProof } from "../../src/core/proof-obligations";
import { authorizeImplementationSpawn, createImplementationAttemptContext } from "../../src/core/implementation-retry";
import {
  SILENCE_HORIZON_MS,
  describeAgentLiveness,
  judgeAgentLiveness,
  renderHostIdentity,
  type HostIdentity,
} from "../../src/core/roster-liveness";
import { currentHostIdentity } from "../../src/machine";
import type { HostProcessPorts } from "../../src/machine/host-process";
import { publishImplementationAttemptSidecar } from "../../src/implementation-attempt-sidecar";
import { observeGraphAgents } from "../../src/graph-agent-observation";
import { retroFacts } from "../../src/core/retro-facts";
import { parseTaskGraph } from "../../src/state-manager";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { applyEnvOverlayUntilRestored } from "../fixtures/env-overlay";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { FIXTURE_AGENT, FIXTURE_SESSION, SIBLING_AGENT, heldAuthority, heldReservation } from "../fixtures/graph-agents";
import type { Task, TaskGraph } from "../../src/types";

const SESSION = FIXTURE_SESSION;
const PI_SESSION = "22222222-3333-4444-5555-666666666666";
const WORKER = FIXTURE_AGENT;
const SIBLING = SIBLING_AGENT;
const MINUTE = 60_000;

const ASSISTANT_RECORD = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "still working" }] } });
const API_ERROR_RECORD = JSON.stringify({ type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "billing" }] } });

let root: string;
let statePath: string;
let subagents: string;
let config: string;
let headSha: string;
let restoreEnv: () => void;

beforeEach(() => {
  root = canonicalTempDir("loom-reclaim-liveness-");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), ".loom-state/\nsubagents/\nclaude-config/\n");
  execFileSync("git", ["add", ".gitignore"], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
  headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  mkdirSync(join(root, ".loom-state"));
  statePath = join(root, ".loom-state", "active_task_graph.json");
  subagents = join(root, "subagents");
  config = join(root, "claude-config");
  mkdirSync(subagents);
  mkdirSync(join(config, "projects", "-work-project"), { recursive: true });
  restoreEnv = applyEnvOverlayUntilRestored({
    LOOM_STATE_PATH: statePath,
    CLAUDE_PROJECT_DIR: root,
    LOOM_SUBAGENT_DIR: subagents,
    CLAUDE_CONFIG_DIR: config,
  });
});

afterEach(() => {
  restoreEnv();
  rmSync(root, { recursive: true, force: true });
});

const backdate = (path: string, ageMs: number): void => {
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
};

/** T1's declared artifact, absent when its attempt was reserved. */
const T1_BASELINE = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];

/** T1, executing under an attempt reserved `ageMs` ago, and an idle T2. */
function writeHeldGraph(
  ageMs: number,
  t1Fields: (authority: ImplementationAttemptAuthority) => Partial<Task> = () => ({}),
): ImplementationAttemptAuthority {
  const held = heldReservation("T1", new Date(Date.now() - ageMs).toISOString(), { headSha, taskScopeBaseline: T1_BASELINE });
  const t1 = taskFixture({
    id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [],
    file_list: ["src/a.ts"], ...(held.active_implementation_attempt === undefined ? {} : t1Fields(held.active_implementation_attempt)), ...held,
  });
  const t2 = taskFixture({ id: "T2", description: "two", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/b.ts"] });
  writeFileSync(statePath, JSON.stringify({ ...graphFixture([t1, t2]), executing_tasks: ["T1"] }, null, 2));
  const authority = held.active_implementation_attempt;
  if (authority === undefined) throw new Error("held T1 carries no authority");
  return authority;
}

/** A Claude Code subagent's transcript, last written `idleMs` ago. */
function transcript(session: string, agentId: string, lines: readonly string[], idleMs: number): void {
  const directory = join(config, "projects", "-work-project", session, "subagents");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `agent-${agentId}.jsonl`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  backdate(path, idleMs);
}

/** A roster of `session` bound to this graph by its pointer, each line written as given. */
function roster(session: string, lines: readonly string[], ageMs = 0): void {
  writeFileSync(join(subagents, `${session}.task_graph`), statePath);
  const path = join(subagents, `${session}.active`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  backdate(path, ageMs);
}

/** The Implementation Binding Claude Code's registration publishes for `agentId`. */
const claim = (agentId: string, authority: ImplementationAttemptAuthority): void => {
  publishImplementationAttemptSidecar({ sessionId: SESSION, agentId, taskGraphPath: statePath, authority });
};

const respawnT1 = () => registerTaskExecutionBatch([{ kind: "implementation", prompt: "Task ID: T1", description: "" }]);

const storedGraph = (): TaskGraph => {
  const parsed = parseTaskGraph(JSON.parse(readFileSync(statePath, "utf8")));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

const storedT1 = (): Task => {
  const t1 = storedGraph().tasks.find((task) => task.id === "T1");
  if (t1 === undefined) throw new Error("T1 missing");
  return t1;
};

describe("a live long-running agent keeps its reservation (loom#301)", () => {
  it("holds a 45-minute-old reservation whose claimant's transcript was written moments ago, though no roster serves the graph", async () => {
    // The pre-ADR-0123 rule saw no roster bound to the graph and an age past
    // 10 minutes, and reclaimed this reservation under its working agent.
    const authority = writeHeldGraph(45 * MINUTE);
    claim(WORKER, authority);
    transcript(SESSION, WORKER, [ASSISTANT_RECORD], 30_000);

    const outcome = await respawnT1();

    expect(outcome).toMatchObject({ kind: "block" });
    expect(outcome.kind === "block" ? outcome.message : "").toMatch(
      new RegExp(`Task T1 is already executing: its reservation is held because agent ${WORKER} is live \\(transcript written 30s ago\\)`, "u"),
    );
    expect(storedT1().active_implementation_attempt).toEqual(authority);
  });

  it("holds an unclaimed reservation while an implementer whose binding is pending is live on the graph", async () => {
    writeHeldGraph(45 * MINUTE);
    roster(SESSION, [`${WORKER}\tcode-implementer-agent`], 45 * MINUTE);
    transcript(SESSION, WORKER, [ASSISTANT_RECORD], 5_000);

    const outcome = await respawnT1();

    expect(outcome.kind === "block" ? outcome.message : "").toContain(`unclaimed, but ${WORKER}`);
  });

  it.skipIf(process.getuid?.() === 0)("holds a reservation whose claimant's transcript cannot be read, while its session writes", async () => {
    const authority = writeHeldGraph(45 * MINUTE);
    claim(WORKER, authority);
    roster(SESSION, [`${WORKER}\tcode-implementer-agent`], 45 * MINUTE);
    transcript(SESSION, WORKER, [ASSISTANT_RECORD], 2 * SILENCE_HORIZON_MS);
    const transcriptFile = join(config, "projects", "-work-project", SESSION, "subagents", `agent-${WORKER}.jsonl`);
    chmodSync(transcriptFile, 0o000);
    try {
      const outcome = await respawnT1();
      expect(outcome.kind === "block" ? outcome.message : "").toMatch(
        new RegExp(`its reservation is held because agent ${WORKER} is unknown \\(transcript unreadable; session silent \\d+s\\)`, "u"),
      );
      expect(storedT1().active_implementation_attempt).toEqual(authority);
    } finally {
      chmodSync(transcriptFile, 0o600);
    }
  });

  it("holds every reservation when the graph's agents could not be observed, naming why in the refusal", async () => {
    const authority = writeHeldGraph(45 * MINUTE);

    const outcome = await registerTaskExecutionBatch(
      [{ kind: "implementation", prompt: "Task ID: T1", description: "" }],
      "parallel",
      { kind: "unavailable", reason: "cannot list implementation sidecars: EIO" },
    );

    expect(outcome).toEqual({
      kind: "block",
      message: "BLOCKED: Task T1 is already executing: its reservation is held because its agent cannot be judged: " +
        "the graph's agents could not be observed (cannot list implementation sidecars: EIO).",
    });
    expect(storedT1().active_implementation_attempt).toEqual(authority);
  });
});

describe("a gone agent's reservation is reclaimed with its reason", () => {
  it("reclaims an aborted Claude Code claimant's reservation at once, though a sibling implementer is live", async () => {
    const authority = writeHeldGraph(5 * MINUTE);
    claim(WORKER, authority);
    transcript(SESSION, WORKER, [ASSISTANT_RECORD, API_ERROR_RECORD], 3 * MINUTE);
    roster(SESSION, [`${SIBLING}\tcode-implementer-agent`]);
    transcript(SESSION, SIBLING, [ASSISTANT_RECORD], 1_000);

    const outcome = await respawnT1();

    expect(outcome.kind).toBe("registered");
    expect(storedT1().implementation_attempt_history).toEqual([expect.objectContaining({
      authorityDigest: authority.authorityDigest,
      transition: "infrastructure-blocked",
      failureKinds: ["environment-fault:reservation-reclaimed", "reclaim-reason:agent-aborted", "reservation-reclaimed"],
    })]);
    const digest = retroFacts(storedGraph()).waves[0];
    expect(digest?.reclaimReasons).toEqual({ "agent-aborted": 1 });
    expect(digest?.tasks.find(({ taskId }) => taskId === "T1")?.reclaims).toEqual([
      { observedAt: expect.any(String), reason: "agent-aborted" },
    ]);
  });

  it("judges the Task's Type Reshapes again only when no agent ran: a lost one may have written the file that uses the new shape (ADR-0168)", async () => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "type Kind = 1");
    writeFileSync(join(root, "src", "uses.ts"), "switch (x as Kind) {}");
    const authority = writeHeldGraph(45 * MINUTE, () => ({ reshaped_types: [{ type: "Kind", path: "src/a.ts", change: "case", waivers: [] }] }));

    expect(await respawnT1()).toMatchObject({ kind: "block", message: expect.stringContaining("src/uses.ts may have to cover the new case") });
    claim(WORKER, authority);
    transcript(SESSION, WORKER, [ASSISTANT_RECORD, API_ERROR_RECORD], 3 * MINUTE);
    expect(await respawnT1()).toMatchObject({ kind: "registered" });
  });

  it("reclaims a claimant whose own transcript has been silent past the horizon, as agent-silent", async () => {
    const authority = writeHeldGraph(2 * SILENCE_HORIZON_MS);
    claim(WORKER, authority);
    transcript(SESSION, WORKER, [ASSISTANT_RECORD], SILENCE_HORIZON_MS + MINUTE);

    expect(await respawnT1()).toMatchObject({ kind: "registered" });
    expect(storedT1().implementation_attempt_history).toEqual([expect.objectContaining({
      authorityDigest: authority.authorityDigest,
      failureKinds: ["environment-fault:reservation-reclaimed", "reclaim-reason:agent-silent", "reservation-reclaimed"],
    })]);
  });

  it("reclaims a reservation stranded by a spawn the harness refused after admission, once its start window passes", async () => {
    // loom#301 W1 and W4: registration reserved the Tasks, then the harness
    // refused the Agent call, so no agent ever started.
    const authority = writeHeldGraph(11 * MINUTE);

    expect(await respawnT1()).toMatchObject({ kind: "registered" });
    expect(storedT1().implementation_attempt_history).toEqual([expect.objectContaining({
      authorityDigest: authority.authorityDigest,
      failureKinds: ["environment-fault:reservation-reclaimed", "reclaim-reason:unclaimed", "reservation-reclaimed"],
    })]);
  });

  it("keeps the reclaim but installs no replacement when the reclaim reaches the Environment Block Cap (ADR-0130)", async () => {
    // Two environment blocks already stand on semantic attempt 1; the reclaim is the third.
    const prior = [1, 2].map((index) => {
      const attempt = heldAuthority("T1", new Date(Date.now() - (60 - index) * MINUTE).toISOString(), {
        headSha, taskScopeBaseline: T1_BASELINE, reservationId: `blocked-T1-${index}`,
      });
      const settled = settleImplementationAttempt({
        id: "T1", status: "pending", proof: derivePendingTaskProof({
          declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: ["src/a.ts"],
        }),
        active_implementation_attempt: attempt,
        implementation_attempt_history: [],
      }, attempt, attempt, {
        schemaVersion: 1,
        kind: "implementation-observation-unavailable",
        observedAt: new Date(Date.now() - (50 - index) * MINUTE).toISOString(),
        failure: { kind: "observation-unavailable", fault: environmentFault("transcript-unavailable", "no resolvable transcript path") },
      }, observedByteScope([]));
      if (!settled.ok || settled.value.kind === "ignored") throw new Error("prior block fixture failed");
      return settled.value.receipt;
    });
    const authority = writeHeldGraph(11 * MINUTE, (held) => {
      const lineage = { id: "T1", implementation_attempt_history: prior, implementation_retry_protocol: 2 as const, implementation_retry_history_start: 0 };
      const admission = authorizeImplementationSpawn(lineage, "Task ID: T1", undefined);
      if (!admission.ok) throw new Error(admission.error);
      return {
        ...lineage,
        active_implementation_context: createImplementationAttemptContext({ authority: held, prompt: "Task ID: T1", admission }),
      };
    });

    const outcome = await respawnT1();

    const history = storedT1().implementation_attempt_history ?? [];
    expect(history).toHaveLength(3);
    const reclaim = history[2]!;
    expect(reclaim).toMatchObject({ authorityDigest: authority.authorityDigest, transition: "infrastructure-blocked" });
    expect(outcome).toEqual({
      kind: "block",
      message: "BLOCKED: Task T1 reached the Environment Block Cap (3 consecutive environment blocks on one semantic attempt) " +
        `when its stale reservation was reclaimed, a terminal implementation failure (${reclaim.failureKinds.join(", ")}); ` +
        "after fixing each environment fault " +
        `(reservation-reclaimed: ${environmentFaultFix("reservation-reclaimed")}), remediate it: ` +
        `helper orchestration remediate --task 'T1' --receipt '${reclaim.receiptId}' --reason '<why a fresh attempt is now sanctioned>'`,
    });
    // The reclaim stands; nothing replaced the attempt it released.
    expect(storedT1().active_implementation_attempt).toBeUndefined();
    expect(storedGraph().executing_tasks).toEqual([]);
    expect(retroFacts(storedGraph()).waves[0]?.environmentEscalations).toBe(1);
  });
});

describe("a Pi entry is judged by its host process (loom#227)", () => {
  const PI_ROW = "call_chatcmpl-7f3a";
  const EXITED_PID = 2 ** 22 + 7; // above Linux's default pid_max: no process holds it

  /** This process's identity as a Pi host records it on `platform`, whose `/proc` stat reads as `stat`. */
  const identityOn = (platform: NodeJS.Platform, stat: () => string): HostIdentity => {
    const ports: HostProcessPorts = {
      platform,
      selfPid: process.pid,
      signal: () => undefined,
      readStat: stat,
      warn: () => undefined,
    };
    return currentHostIdentity(ports);
  };
  const statUnreadable = (): never => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  const statNeverRead = (): never => {
    throw new Error("a platform without /proc start times reads no stat");
  };

  it.each<[string, () => HostIdentity, string]>([
    ["as this platform records it", () => currentHostIdentity(), ""],
    ["on a platform without /proc start times (darwin)", () => identityOn("darwin", statNeverRead), ":-"],
    ["on Linux, its start time unreadable", () => identityOn("linux", statUnreadable), ":?"],
  ])("holds an unclaimed reservation while the Pi process that wrote its row runs, %s", async (_case, identityOf, marker) => {
    const identity = identityOf();
    const column = renderHostIdentity(identity);
    if (marker !== "") expect(column).toBe(`host:${process.pid}${marker}`);
    writeHeldGraph(45 * MINUTE);
    roster(PI_SESSION, [`${PI_ROW}\t\t${column}`], 45 * MINUTE);

    const outcome = await respawnT1();

    // The row's liveness is worded by the one describer, so a host whose start
    // time was not recorded (darwin, or an unreadable Linux stat) says its pid
    // reuse is unguarded, and a recorded one does not.
    const live = describeAgentLiveness(judgeAgentLiveness({
      kind: "hosted", host: identity, process: { kind: "running" }, silence: { kind: "silent", ms: 0 },
    }));
    expect(live.endsWith("cannot be told apart)")).toBe(identity.start.kind === "unrecorded");
    expect(outcome).toEqual({
      kind: "block",
      message: `BLOCKED: Task T1 is already executing: its reservation is held because unclaimed, but ${PI_ROW} (${live}) may be serving it.`,
    });
  });

  it("reclaims it once that Pi process has exited", async () => {
    writeHeldGraph(45 * MINUTE);
    roster(PI_SESSION, [`${PI_ROW}\t\thost:${EXITED_PID}:-`]);

    const observed = observeGraphAgents(statePath);
    expect(observed).toMatchObject({
      kind: "observed",
      graph: { agents: [{ agentId: PI_ROW, liveness: { kind: "gone", reason: "host-exited" } }] },
    });
    expect((await respawnT1()).kind).toBe("registered");
    expect(storedT1().implementation_attempt_history?.[0]?.failureKinds)
      .toEqual(["environment-fault:reservation-reclaimed", "reclaim-reason:unclaimed", "reservation-reclaimed"]);
  });
});

describe("an executing Task always holds a judgeable reservation (ADR-0098)", () => {
  it("refuses at load a graph whose executing Task holds no attempt authority, so no reservation escapes judgment", () => {
    const t1 = taskFixture({ id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/a.ts"] });
    const parsed = parseTaskGraph({ ...graphFixture([t1]), executing_tasks: ["T1"] });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain('legacy State File refused (ADR-0098): Task "T1" in executing_tasks without active_implementation_attempt');
  });
});
