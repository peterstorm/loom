/**
 * A Pi child held open by its own stop (ADR-0216): who is held, by what, how
 * often, and every doubt that lets a child go. The counts, the ledger, the
 * TaskGraph and the child's record are real files; the runner and the lock are
 * the stop checks' fakes. `child-hold-session.test.ts` runs the same through
 * Pi's own session.
 */

import { chmodSync, existsSync,mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiChildHold, FINAL_REPORT_REQUEST, PRODUCTION_CHILD_HOLD_PORTS, type PiChildHoldPorts } from "../../../pi/child-hold";
import { CHILD_HOLD_MESSAGE, childStopKey, childStopPath, describeChildStop, forgetChildStop, readChildStop } from "../../../pi/child-stop-record";
import { createPiChildWriteGrants, type ActiveChildWriteGrant } from "../../../pi/child-write-grant";
import { AFFECTED_STOP_CHECK_MAX_BLOCKS, type StopCheckRunnerLock } from "../../src/core/affected-stop-check-types";
import { parseAuthorizedWaveCompletionCheck } from "../../src/core/completion-suite";
import type { ImplementationAuthorityDigest } from "../../src/core/implementation-completion";
import { success } from "../../src/core/orchestration-contract/identity";
import { PHASE_END_MAX_BLOCKS } from "../../src/core/phase-end-refusal";
import type { StopCheckShellPorts } from "../../src/handlers/subagent-stop/acceptance-stop-check";
import { FILE_BLOCK_COUNTERS } from "../../src/handlers/subagent-stop/stop-block-counters";
import { epochOf, fsSessionRegistry, type SessionTaskGraphPointerBinding } from "../../src/machine";
import type { Phase } from "../../src/types";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { attemptRootAt } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { heldReservation, holding } from "../fixtures/graph-agents";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { agentIdOf, agentTypeOf, IMPLEMENTER_TYPE, sessionIdOf } from "../fixtures/machine-identities";
import { i6Graph, OWED_ERA, requiredTask } from "../fixtures/red-then-green-status-fixtures";
import { CANONICAL_SPEC } from "../fixtures/spec-index-fixture";
import { recordingStopCheckPorts } from "../fixtures/stop-check-runners";

const PARENT = sessionIdOf("pi-hold-parent");
const CHILD = sessionIdOf("pi-hold-child");
const GRANT_AGENT = agentIdOf("pi-grant-0123456789abcdef");
const KEY = childStopKey(PARENT, GRANT_AGENT);
const POINTER = { directory: "/state", pointerName: "p", registryName: "r", target: "/graph.json" } as unknown as SessionTaskGraphPointerBinding;
const TEST_NAME = "payload > parses";
const TASK_FILES = ["src/one.test.ts", "src/one.ts"];
const attempt = (reservedAt: string, reservationId: string) => heldReservation("T1", reservedAt, {
  reservationId, dirtySetBaseline: [], taskScopeBaseline: TASK_FILES.map((artifact) => ({ artifact, snapshot: { kind: "missing" as const } })),
});
const HELD = attempt("2026-12-28T00:00:00.000Z", "first");
const ATTEMPT = HELD.active_implementation_attempt?.authorityDigest;

const savedDirectory = process.env.LOOM_SUBAGENT_DIR;
let root: CanonicalRepositoryRoot;

beforeEach(() => {
  const parsed = parseCanonicalRepositoryRoot(canonicalTempDir("loom-pi-hold-"));
  if (!parsed.ok) throw new Error("root fixture");
  root = parsed.value;
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
});
afterEach(() => {
  if (savedDirectory === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = savedDirectory;
  rmSync(root, { recursive: true, force: true });
});

const graphPath = (): string => join(root, ".pi/state/active_task_graph.json");
const counterFile = (counter: string): string => join(root, "subagents", `${KEY}.${counter}-stop-check.json`);

function plant(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const junit = (failed: boolean): Uint8Array => new TextEncoder().encode(
  `<testsuites><testsuite name="s" tests="1"><testcase classname="src/one.test.ts" name="${TEST_NAME}">` +
  `${failed ? '<failure type="AssertionError"/>' : ""}</testcase></testsuite></testsuites>`);

const grantBase = () => ({
  kind: "active", agentId: GRANT_AGENT, pointerBinding: POINTER, evidenceLedger: { sessionId: PARENT, agentType: IMPLEMENTER_TYPE },
}) as const;
const taskGrant = (): ActiveChildWriteGrant => ({ ...grantBase(), implementationTask: { taskId: "T1", taskGraphPath: graphPath() } });
const phaseGrant = (phase: Phase): ActiveChildWriteGrant => ({
  ...grantBase(),
  evidenceLedger: { sessionId: PARENT, agentType: agentTypeOf(`${phase}-agent`) },
  phaseAgent: { phase, agent: `${phase}-agent`, taskGraphPath: graphPath() },
});

type ChildOptions = Readonly<{
  grant?: ActiveChildWriteGrant;
  shell?: Partial<StopCheckShellPorts>;
  ports?: Partial<PiChildHoldPorts>;
  /** The messages of the child's session. */
  messages?: readonly unknown[];
}>;

/** One child process: its hold over one session, what its runner finds next, and what it printed and left open. */
function child(options: ChildOptions = {}) {
  const state = { failing: true, notes: [] as string[], kept: [] as (readonly [ImplementationAuthorityDigest, string])[], signals: [] as AbortSignal[] };
  const grants = createPiChildWriteGrants();
  if (options.grant !== undefined) grants.active.set(CHILD, options.grant);
  const { ports: shell, launches } = recordingStopCheckPorts({ root, report: () => junit(state.failing) });
  const hold = createPiChildHold(grants, {
    stopChecks: (signal) => {
      state.signals.push(signal);
      return { ...shell, keepOpen: (attempt, _open, end) => { state.kept.push([attempt, end]); return null; }, ...options.shell };
    },
    taskMutation: () => { throw new Error("not owed"); },
    taskOwnerCheck: () => { throw new Error("not owed"); },
    lint: () => success({ kind: "clean" }),
    onTermination: () => () => undefined,
    note: (line) => state.notes.push(line),
    ...options.ports,
  });
  const ctx = {
    sessionManager: {
      getSessionId: () => CHILD,
      getEntries: () => [{ type: "session_info" }, ...(options.messages ?? []).map((message) => ({ type: "message", message }))],
    },
  };
  hold.observeAgentStart(ctx);
  const ends = (event: Readonly<Record<string, unknown>> = {}) =>
    hold.beforeSettle({ type: "agent_before_settle", entries: [], continue: false, outcome: "completed", ...event } as never, ctx);
  return { ...state, state, launches, ends, hold, ctx };
}

/** The text a held child is given, or null when it was let go. */
const heldBy = (result: Awaited<ReturnType<ReturnType<typeof child>["ends"]>>): string | null => {
  if (result === undefined) return null;
  expect(result.continue).toBe(true);
  const entry = result.entries?.at(-1);
  if (entry?.type !== "custom_message" || typeof entry.content !== "string") throw new Error("a hold is a custom message");
  expect(entry).toMatchObject({ customType: CHILD_HOLD_MESSAGE, display: true });
  return entry.content;
};

describe("an implementation child", () => {
  beforeEach(() => {
    plant(".pi/state/active_task_graph.json", JSON.stringify({
      ...holding(i6Graph([requiredTask("T1", OWED_ERA, TASK_FILES)]), "T1", HELD),
      verification_manifest: i6RunnerManifest(), spec_trace_version: 2,
    }));
    fsSessionRegistry.appendEvidence(PARENT, epochOf(GRANT_AGENT, IMPLEMENTER_TYPE), [{ kind: "FileWrite", path: join(root, "src/one.ts"), via: "tool" }]);
  });

  it("is held by a failing affected test its own writes reach, told why and asked for its whole report, and let go once it passes", async () => {
    const run = child({ grant: taskGrant() });
    const earlier = { type: "custom", customType: "other", data: 1 };
    const result = await run.ends({ entries: [earlier] });
    expect(result?.entries?.[0]).toBe(earlier);
    const text = heldBy(result);
    expect(text).toContain(TEST_NAME);
    expect(text).toMatch(new RegExp(`\n\n${FINAL_REPORT_REQUEST.slice(0, 40)}`));
    expect(run.launches[0]?.args).toContain("src/one.ts");
    expect(readChildStop(KEY)).toEqual({ kind: "checked", holds: 1 });

    run.state.failing = false;
    expect(heldBy(await run.ends())).toBeNull();
    expect(readChildStop(KEY)).toEqual({ kind: "checked", holds: 1 });
    expect(run.state.kept).toEqual([[ATTEMPT, "held"], [ATTEMPT, "went-ahead"]]);
    expect(run.notes).toEqual([]);
  });

  it("is let go at the cap of Claude Code, and stays let go when another extension continues it", async () => {
    const run = child({ grant: taskGrant() });
    for (let stop = 1; stop <= AFFECTED_STOP_CHECK_MAX_BLOCKS; stop++) expect(heldBy(await run.ends()), `stop ${stop}`).not.toBeNull();
    expect(heldBy(await run.ends())).toBeNull();
    expect(heldBy(await run.ends())).toBeNull();
    expect(run.launches).toHaveLength(AFFECTED_STOP_CHECK_MAX_BLOCKS);
    expect(readChildStop(KEY)).toEqual({ kind: "checked", holds: AFFECTED_STOP_CHECK_MAX_BLOCKS });
    expect(run.notes[0]).toContain(`${AFFECTED_STOP_CHECK_MAX_BLOCKS}`);
  });

  it.each<[string, () => void]>([
    ["gone", () => rmSync(counterFile("affected"))],
    ["set back", () => writeFileSync(counterFile("affected"), '{"blocks":0}')],
    ["damaged", () => writeFileSync(counterFile("affected"), "{")],
    ["not writable", () => { rmSync(counterFile("affected")); mkdirSync(counterFile("affected")); }],
  ])("is not held on a count that is %s", async (_label, lose) => {
    const run = child({ grant: taskGrant() });
    expect(heldBy(await run.ends())).not.toBeNull();
    lose();
    expect(heldBy(await run.ends())).toBeNull();
    expect(run.notes).toHaveLength(1);
  });

  it("is not held when its first count cannot be written", async () => {
    const run = child({ grant: taskGrant() });
    chmodSync(join(root, "subagents"), 0o555);
    const result = await run.ends().finally(() => chmodSync(join(root, "subagents"), 0o755));
    expect(run.launches).toHaveLength(1);
    expect(heldBy(result)).toBeNull();
    expect(run.notes).toEqual([expect.stringContaining("the parent will not learn that this child checked itself"), expect.stringMatching(/EACCES.*affected-stop-check\.json/)]);
  });

  it("is let go when another stop holds the runner lock, saying so", async () => {
    const held: StopCheckRunnerLock = { kind: "held", reason: "another stop is running" };
    const run = child({ grant: taskGrant(), shell: { acquireRunner: () => held } });
    expect(heldBy(await run.ends())).toBeNull();
    expect(run.notes).toEqual([expect.stringContaining("another stop is running")]);
    expect(readChildStop(KEY)).toEqual({ kind: "checked", holds: 0 });
  });

  it("is let go when it was told to end while its tests ran, and the run was told to stop", async () => {
    let end = (): void => undefined;
    let listening = 0;
    const run = child({
      grant: taskGrant(),
      ports: { onTermination: (told) => { end = told; listening += 1; return () => { listening -= 1; }; } },
      shell: { acquireRunner: () => { expect(listening).toBe(1); end(); return { kind: "acquired", release: () => null }; } },
    });
    expect(heldBy(await run.ends())).toBeNull();
    expect(run.state.signals.map(({ aborted }) => aborted)).toEqual([true]);
    expect(run.notes).toEqual(["this child was told to end while it was checked"]);
    expect(listening).toBe(0);
  });

  it.each<[string, Readonly<Record<string, unknown>>]>([
    ["an aborted run", { outcome: "aborted" }],
    ["a run that ended in an error", { outcome: "error" }],
    ["a run another extension already continues", { continue: true }],
  ])("is not judged at the end of %s", async (_label, event) => {
    const run = child({ grant: taskGrant() });
    expect(await run.ends(event)).toBeUndefined();
    expect(run.launches).toEqual([]);
    expect(readChildStop(KEY)).toEqual({ kind: "unchecked" });
  });

  it("never throws: a TaskGraph that is gone lets it end with a note, and leaves no word that it was checked", async () => {
    const run = child({ grant: taskGrant() });
    rmSync(graphPath());
    expect(await run.ends()).toBeUndefined();
    expect(run.notes).toEqual([expect.stringMatching(/its parent alone judges it: the TaskGraph .* is gone$/)]);
    expect(readChildStop(KEY)).toEqual({ kind: "unchecked" });
  });

  it("says that the contract stubs could not be written, before it judges the checks", async () => {
    const run = child({ grant: taskGrant() });
    writeFileSync(graphPath(), "{");
    expect(await run.ends()).toBeUndefined();
    expect(run.notes[0]).toContain("contract stubs of T1");
  });

  it("keeps what stays open for the attempt it started with, not for one that began later", async () => {
    const run = child({ grant: taskGrant() });
    const graph = JSON.parse(readFileSync(graphPath(), "utf8")) as { tasks: Record<string, unknown>[] };
    writeFileSync(graphPath(), JSON.stringify({ ...graph, tasks: [{ ...graph.tasks[0], ...attempt("2026-12-28T09:00:00.000Z", "later") }] }));
    run.hold.observeAgentStart(run.ctx);
    await run.ends();
    expect(run.state.kept).toEqual([[ATTEMPT, "held"]]);
  });

  it("says that what stays open is not kept when its attempt cannot be read, and is judged all the same", async () => {
    const bytes = readFileSync(graphPath());
    writeFileSync(graphPath(), "{");
    const run = child({ grant: taskGrant() });
    writeFileSync(graphPath(), bytes);
    expect(run.notes).toEqual([expect.stringContaining("what the stops of T1 leave open will not be kept")]);
    expect(heldBy(await run.ends())).toContain(TEST_NAME);
    expect(run.state.kept).toEqual([]);
  });

  it("is never held without an active grant that names the parent's ledger", async () => {
    const { evidenceLedger: _ledger, ...unaddressed } = taskGrant();
    const { implementationTask: _task, ...panelAgent } = taskGrant();
    for (const grant of [undefined, unaddressed as ActiveChildWriteGrant, panelAgent as ActiveChildWriteGrant,
      { ...taskGrant(), kind: "roster-cleanup-pending", pointerBinding: null } as ActiveChildWriteGrant]) {
      const run = child({ grant });
      expect(await run.ends()).toBeUndefined();
      expect(run.launches).toEqual([]);
      expect(run.notes).toEqual([]);
    }
  });
});

describe("a phase child", () => {
  const SPEC_DIR = ".claude/specs/2026-12-28-run";
  const SPEC = `${SPEC_DIR}/spec.md`;
  const wrote = (path: string) => [{ role: "assistant", content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: join(root, path) } }] }];
  const start = (phase: Phase): void => plant(".pi/state/active_task_graph.json", JSON.stringify({
    current_phase: phase, phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null, spec_dir: SPEC_DIR, tasks: [], wave_gates: {},
  }));

  it("is held over a spec the next phase refuses, in that parser's words, and let go once it is accepted", async () => {
    start("specify");
    plant(SPEC, "# spec\n");
    const run = child({ grant: phaseGrant("specify"), messages: wrote(SPEC) });
    const text = heldBy(await run.ends());
    expect(text).toContain("specify-agent completed but phase transition is not ready");
    expect(text).toContain(`spec file ${SPEC} is not a canonical specification`);
    expect(text).toContain(FINAL_REPORT_REQUEST);
    plant(SPEC, CANONICAL_SPEC);
    expect(heldBy(await run.ends())).toBeNull();
    expect(run.notes).toEqual([]);
    expect(readChildStop(KEY)).toEqual({ kind: "checked", holds: 1 });
    // The child judges; only its parent moves the phase.
    expect(JSON.parse(readFileSync(graphPath(), "utf8"))).toMatchObject({ current_phase: "specify", phase_artifacts: {} });
  });

  it("is held for the plans its own session wrote", async () => {
    start("architecture");
    const plans = [".claude/plans/2026-12-28-run.md", ".claude/plans/2026-12-28-draft.md"];
    for (const plan of plans) plant(plan, "# Plan\n");
    const run = child({ grant: phaseGrant("architecture"), messages: plans.flatMap(wrote).map((message, index) => ({ ...message, content: [{ ...message.content[0], id: `w${index}` }] })) });
    expect(heldBy(await run.ends())).toContain("this run has 2 plans on disk");
  });

  it("is let go at the cap, and on a count that was lost", async () => {
    start("specify");
    plant(SPEC, "# spec\n");
    const capped = child({ grant: phaseGrant("specify"), messages: wrote(SPEC) });
    for (let stop = 1; stop <= PHASE_END_MAX_BLOCKS; stop++) expect(heldBy(await capped.ends())).toContain(`block ${stop} of ${PHASE_END_MAX_BLOCKS}`);
    expect(heldBy(await capped.ends())).toBeNull();
    expect(capped.notes).toEqual([`specify-agent is not held open over its artifact: the agent was held open ${PHASE_END_MAX_BLOCKS} times over it`]);

    forgetChildStop(KEY);
    const lost = child({ grant: phaseGrant("specify"), messages: wrote(SPEC) });
    expect(heldBy(await lost.ends())).not.toBeNull();
    rmSync(counterFile("phase-end"));
    expect(heldBy(await lost.ends())).toBeNull();
    expect(lost.notes).toEqual([expect.stringContaining("the count was lost")]);
  });

  it.each<[string, Phase, Phase, readonly unknown[], number]>([
    ["left no document, which its parent refuses", "specify", "specify", [], 0],
    ["ends a phase that is no longer current", "clarify", "specify", [], 0],
    ["has a session that cannot be read", "specify", "specify", [{ role: "assistant", content: 7 }], 1],
  ])("is not held when it %s", async (_label, current, ended, messages, notes) => {
    start(current);
    const run = child({ grant: phaseGrant(ended), messages });
    expect(await run.ends()).toBeUndefined();
    expect(run.notes).toHaveLength(notes);
  });
});

describe("the word a child leaves", () => {
  it("is absent, readable or damaged, and each is told as what it is", () => {
    expect(describeChildStop(readChildStop(KEY))).toMatch(/^this child did not check itself before it ended: its Pi is older than 0\.87\.0/);
    mkdirSync(dirname(childStopPath(KEY)), { recursive: true });
    for (const [text, told] of [
      ['{"holds":0}', null],
      ['{"holds":2}', "this child checked itself and was held open 2 time(s) before it ended"],
      ['{"holds":-1}', expect.stringContaining("must be a non-negative integer")],
      ['{"holds":1.5}', expect.stringContaining("must be a non-negative integer")],
      ['{"holds":"1"}', expect.stringContaining("must be a non-negative integer")],
      ['{"holds":1,"at":2}', expect.stringContaining("whether this child checked itself cannot be read: ")],
      ["[]", expect.stringContaining("the record must be an object")],
    ] as const) {
      writeFileSync(childStopPath(KEY), text);
      expect(describeChildStop(readChildStop(KEY)), text).toEqual(told);
    }
  });

  it("is forgotten with the counts, and what stays is named", () => {
    mkdirSync(dirname(childStopPath(KEY)), { recursive: true });
    writeFileSync(childStopPath(KEY), '{"holds":2}');
    FILE_BLOCK_COUNTERS.record("affected", KEY, 2);
    expect(forgetChildStop(KEY)).toEqual([]);
    expect([existsSync(childStopPath(KEY)), existsSync(counterFile("affected"))]).toEqual([false, false]);
    mkdirSync(childStopPath(KEY));
    expect(forgetChildStop(KEY)).toEqual([expect.stringContaining("pi-child-stop.json")]);
  });
});

describe("the production ports", () => {
  it("end a running test command when the child is told to end", async () => {
    plant("endless.mjs", "setInterval(() => 0, 1000);\n");
    const check = parseAuthorizedWaveCompletionCheck({
      kind: "project-command", checkId: "project:hold", scope: "wave", executable: "node", args: ["endless.mjs"],
      cwd: ".", timeoutMs: 5_000, reportPolicy: { kind: "not-required" },
    });
    if (!check.ok || check.value.kind !== "project-command") throw new Error("check fixture");
    const ended = new AbortController();
    const running = PRODUCTION_CHILD_HOLD_PORTS.stopChecks(ended.signal).runCheck(check.value, attemptRootAt(root));
    setTimeout(() => ended.abort(), 30);
    expect(await running).toMatchObject({ ok: false, error: { kind: "cancelled" } });
  });

  it("hear both signals that end a child, only while they listen", () => {
    const before = [process.listenerCount("SIGTERM"), process.listenerCount("SIGHUP")];
    let ended = 0;
    const stop = PRODUCTION_CHILD_HOLD_PORTS.onTermination(() => { ended += 1; });
    process.emit("SIGTERM");
    process.emit("SIGHUP");
    stop();
    expect(ended).toBe(2);
    expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGHUP")]).toEqual(before);
  });
});
