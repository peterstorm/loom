/**
 * The recorder's in-flight I6 notice on Claude Code (ADR-0124): the epoch is
 * read before the call's facts are appended, and the notice those facts owe
 * the model rides back as PostToolUse `additionalContext`. A fault in the
 * notice never costs the call its evidence.
 */

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loomCommandsAt } from "../../fixtures/loom-package-root";
import { claudeRedThenGreenWatch, runRecordEvidence, type RedThenGreenWatchFn } from "../../../src/handlers/post-tool-use/record-evidence";
import {
  productionRedThenGreenFeedbackPorts,
  watchRedThenGreen,
  type RedThenGreenAttempt,
} from "../../../src/handlers/red-then-green-feedback";
import { epochOf, eventsForEpoch, type SessionRegistry } from "../../../src/machine";
import type { HookResult, TaskGraph } from "../../../src/types";
import { armedClaudeImplementation, type ArmedClaudeImplementation } from "../../fixtures/claude-implementation-attempt";
import { IMPLEMENTER_TYPE, agentIdOf, sessionIdOf } from "../../fixtures/machine-identities";
import { withRedThenGreen } from "../../fixtures/red-then-green-proof";
import { I6_MANIFEST, OWED_ERA, failing, i6Graph, passing, report, requiredTask } from "../../fixtures/red-then-green-status-fixtures";
import { IMPL, ROOT, renderAll, type Step } from "../../fixtures/red-then-green-epochs";
import { inMemorySessionRegistry } from "../../machine/fake-session-registry";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../../../src/machine/types";

const COMMANDS = loomCommandsAt("/loom");

const session = sessionIdOf("record-evidence-rtg-notice");
const agent = agentIdOf("rtg-notice-implementer");
const epoch = epochOf(agent, IMPLEMENTER_TYPE);
const ATTEMPT: RedThenGreenAttempt = { taskGraphPath: "/repo/.claude/state/active_task_graph.json", taskId: "T1", ledger: session, epoch };
const GRAPH = i6Graph([requiredTask("T1", OWED_ERA)]);

/** The production watch over the fixture graph and root, reading the recorder's own registry. */
const fixtureWatch: RedThenGreenWatchFn = (_session, _binding, registry) => {
  const watched = watchRedThenGreen(ATTEMPT, {
    ...productionRedThenGreenFeedbackPorts(COMMANDS, registry),
    loadGraph: () => GRAPH,
    repositoryRoot: () => ({ ok: true, root: ROOT }),
  });
  return watched.kind === "owed" ? watched.noticeAfter : null;
};

async function boundRegistry(steps: readonly Step[]): Promise<SessionRegistry> {
  const registry = inMemorySessionRegistry();
  await registry.markActive(session, agent);
  await registry.bind(session, IMPLEMENTER_TYPE, agent);
  registry.appendEvidence(session, epoch, renderAll(steps));
  return registry;
}

const writeImpl = (event = "PostToolUse"): string => JSON.stringify({
  session_id: session, agent_id: agent, hook_event_name: event, cwd: ROOT, tool_use_id: "w1",
  tool_name: "Write", tool_input: { file_path: join(ROOT, IMPL), content: "x" }, tool_response: { type: "update", filePath: join(ROOT, IMPL) },
});

const contextOf = (result: HookResult): string => {
  expect(result.kind).toBe("post-tool-use-context");
  return result.kind === "post-tool-use-context" ? result.context : "";
};

describe("record-evidence's red-then-green notice", () => {
  it("tells the model at once that the first implementation write came before any red", async () => {
    const registry = await boundRegistry(["write-test"]);
    const result = await runRecordEvidence(writeImpl(), registry, undefined, fixtureWatch);
    expect(contextOf(result)).toContain("proof:red-then-green-unproven:red-missing");
    expect(eventsForEpoch(registry.readEvidence(session), epoch)).toHaveLength(2);
  });

  it("says nothing for a write after the red", async () => {
    expect(await runRecordEvidence(writeImpl(), await boundRegistry(["red"]), undefined, fixtureWatch)).toEqual({ kind: "passthrough" });
  });

  it("never watches a PostToolUseFailure or a Read", async () => {
    const unreachable: RedThenGreenWatchFn = () => { throw new Error("must not watch"); };
    const registry = await boundRegistry([]);
    const failed = JSON.stringify({
      session_id: session, agent_id: agent, hook_event_name: "PostToolUseFailure", cwd: ROOT, tool_use_id: "b1",
      tool_name: "Bash", tool_input: { command: `printf x > ${IMPL}` }, error: "Exit code 1",
    });
    expect(await runRecordEvidence(failed, registry, undefined, unreachable)).toEqual({ kind: "passthrough" });
    const read = JSON.stringify({
      session_id: session, agent_id: agent, hook_event_name: "PostToolUse", cwd: ROOT, tool_use_id: "r1",
      tool_name: "Read", tool_input: { file_path: join(ROOT, IMPL) }, tool_response: { type: "text" },
    });
    expect(await runRecordEvidence(read, registry, undefined, unreachable)).toEqual({ kind: "passthrough" });
    // The failed Bash call's shell write was still recorded.
    expect(eventsForEpoch(registry.readEvidence(session), epoch).some((fact) => fact.kind === "FileWrite")).toBe(true);
  });

  it("records the call's facts when the watch or its notice throws", async () => {
    const throwsBefore: RedThenGreenWatchFn = () => { throw new Error("watch broke"); };
    const throwsAfter: RedThenGreenWatchFn = () => () => { throw new Error("notice broke"); };
    const before = await boundRegistry([]);
    expect(await runRecordEvidence(writeImpl(), before, undefined, throwsBefore)).toEqual({ kind: "passthrough" });
    expect(eventsForEpoch(before.readEvidence(session), epoch)).toHaveLength(1);
    const after = await boundRegistry([]);
    expect(await runRecordEvidence(writeImpl(), after, undefined, throwsAfter))
      .toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("notice broke") });
    expect(eventsForEpoch(after.readEvidence(session), epoch)).toHaveLength(1);
  });
});

describe("record-evidence's notice over a registered attempt", () => {
  let armed: ArmedClaudeImplementation | null = null;
  afterEach(() => {
    armed?.dispose();
    armed = null;
  });

  it("notices a green run after the red with no implementation write recorded", async () => {
    const TEST_FILE = "tests/artifact.test.ts";
    armed = await armedClaudeImplementation({
      label: "rtg-notice",
      verificationPolicy: { regression: { kind: "required" }, newTests: { kind: "required" } },
      fileList: ["src/artifact.ts", TEST_FILE],
      seed: (graph) => ({ ...withRedThenGreen({ ...graph }, "T1"), verification_manifest: I6_MANIFEST }) as unknown as TaskGraph,
      publishSidecar: true,
    });
    const registry = inMemorySessionRegistry();
    await registry.markActive(armed.sessionId, armed.agentId);
    await registry.bind(armed.sessionId, IMPLEMENTER_TYPE, armed.agentId);
    const armedEpoch = epochOf(armed.agentId, IMPLEMENTER_TYPE);
    const run = (failed: boolean): Evidence => ({
      kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npx vitest run tests/artifact.test.ts", exit: failed ? 1 : 0,
      report: report([failed ? failing(TEST_FILE) : passing(TEST_FILE)]),
    });
    registry.appendEvidence(armed.sessionId, armedEpoch, [run(true)]);
    // The watch reads the epoch with the red; the call appends a green, as a passing run would mint it.
    const production = claudeRedThenGreenWatch(armed.sessionId, { agentId: armed.agentId, agentType: IMPLEMENTER_TYPE, epoch: armedEpoch }, registry);
    expect(production).not.toBeNull();
    const notice = production?.([run(false)]) ?? null;
    expect(notice).toContain("proof:red-then-green-unproven:implementation-write-missing");
    expect(notice).toContain("src/artifact.ts");
  });
});
