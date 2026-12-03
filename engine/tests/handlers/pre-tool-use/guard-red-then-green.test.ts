/**
 * PreToolUse `guard-red-then-green` (ADR-0124) on Claude Code: the payload's
 * pending FileWrite facts, the caller's binding by the recorder's own
 * attribution, the attempt its sidecar names, and the shared decision.
 *
 * The last block runs it end to end over a real registered attempt: a
 * committed repository, a TaskGraph whose T1 owes I6, a published
 * implementation sidecar, and the ledger the recorder writes.
 */

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FAIL_CLOSED_ROUTES, KNOWN_HANDLERS } from "../../../src/handler-routes";
import {
  claudeRedThenGreenAttempt,
  productionRedThenGreenFeedbackPorts,
  type ClaudeAttemptResolution,
  type RedThenGreenAttempt,
  type RedThenGreenFeedbackPorts,
} from "../../../src/handlers/red-then-green-feedback";
import { runGuardRedThenGreen, type GuardRedThenGreenDeps } from "../../../src/handlers/pre-tool-use/guard-red-then-green";
import { loomCommandsAt } from "../../fixtures/loom-package-root";
import { epochOf, type SessionRegistry } from "../../../src/machine";
import type { HookResult, TaskGraph } from "../../../src/types";
import { armedClaudeImplementation, type ArmedClaudeImplementation } from "../../fixtures/claude-implementation-attempt";
import { IMPLEMENTER_TYPE, agentIdOf, agentTypeOf, sessionIdOf } from "../../fixtures/machine-identities";
import { withRedThenGreen } from "../../fixtures/red-then-green-proof";
import { I6_MANIFEST, OWED_ERA, failing, i6Graph, report, requiredTask } from "../../fixtures/red-then-green-status-fixtures";
import { IMPL, ROOT, TEST_A, renderAll, type Step } from "../../fixtures/red-then-green-epochs";
import { inMemorySessionRegistry } from "../../machine/fake-session-registry";
import { AGENT_COMMAND_ORIGIN } from "../../../src/machine/types";

const COMMANDS = loomCommandsAt("/loom");

const session = sessionIdOf("guard-red-then-green");
const agent = agentIdOf("guard-rtg-implementer");
const ATTEMPT: RedThenGreenAttempt = {
  taskGraphPath: "/repo/.claude/state/active_task_graph.json",
  taskId: "T1",
  ledger: session,
  epoch: epochOf(agent, IMPLEMENTER_TYPE),
};

const GRAPH = i6Graph([requiredTask("T1", OWED_ERA)]);

/** Ports over the fixture graph and the registry's own ledger. */
const fixturePorts = (registry: SessionRegistry): RedThenGreenFeedbackPorts => ({
  loadGraph: () => GRAPH,
  repositoryRoot: () => ({ ok: true, root: ROOT }),
  readEpoch: (ledger, epoch) => productionRedThenGreenFeedbackPorts(COMMANDS, registry).readEpoch(ledger, epoch),
  commands: COMMANDS,
});

async function boundRegistry(steps: readonly Step[] = []): Promise<SessionRegistry> {
  const registry = inMemorySessionRegistry();
  await registry.markActive(session, agent);
  await registry.bind(session, IMPLEMENTER_TYPE, agent);
  if (steps.length > 0) registry.appendEvidence(session, ATTEMPT.epoch, renderAll(steps));
  return registry;
}

const deps = (registry: SessionRegistry, attempt: ClaudeAttemptResolution = { kind: "attempt", attempt: ATTEMPT }): GuardRedThenGreenDeps => ({
  registry,
  attemptOf: () => attempt,
  ports: fixturePorts,
});

const payload = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ session_id: session, agent_id: agent, tool_name: tool, tool_input: input, cwd: ROOT, ...extra });

const WRITE_IMPL = payload("Write", { file_path: join(ROOT, IMPL), content: "x" });
const SHELL_WRITE_IMPL = payload("Bash", { command: `printf x > ${IMPL}` });

const blocked = (result: HookResult): string => {
  expect(result.kind).toBe("block");
  return result.kind === "block" ? result.message : "";
};

describe("guard-red-then-green", () => {
  it("blocks the first implementation write before any red, by file tool or by shell redirect", async () => {
    const registry = await boundRegistry(["write-test"]);
    expect(blocked(await runGuardRedThenGreen(WRITE_IMPL, deps(registry)))).toContain("proof:red-then-green-unproven:red-missing");
    expect(blocked(await runGuardRedThenGreen(SHELL_WRITE_IMPL, deps(registry)))).toContain(IMPL);
  });

  it("admits the write after a recorded red, and a write to a test file at any time", async () => {
    expect(await runGuardRedThenGreen(WRITE_IMPL, deps(await boundRegistry(["red"])))).toEqual({ kind: "passthrough" });
    expect(await runGuardRedThenGreen(payload("Edit", { file_path: join(ROOT, TEST_A) }), deps(await boundRegistry())))
      .toEqual({ kind: "passthrough" });
  });

  it("a call with no write target never resolves an attempt", async () => {
    const registry = await boundRegistry();
    const unreachable = (): ClaudeAttemptResolution => { throw new Error("must not resolve"); };
    const result = await runGuardRedThenGreen(payload("Bash", { command: "npx vitest run" }), { ...deps(registry), attemptOf: unreachable });
    expect(result).toEqual({ kind: "passthrough" });
  });

  it("admits a caller with no binding, or bound to no implementation attempt", async () => {
    expect(await runGuardRedThenGreen(WRITE_IMPL, deps(inMemorySessionRegistry()))).toEqual({ kind: "passthrough" });
    expect(await runGuardRedThenGreen(WRITE_IMPL, deps(await boundRegistry(), { kind: "none" }))).toEqual({ kind: "passthrough" });
  });

  it("fails open with the reason when it cannot judge", async () => {
    const registry = await boundRegistry();
    const unbound = await runGuardRedThenGreen(WRITE_IMPL, deps(registry, { kind: "unavailable", reason: "not bound yet" }));
    expect(unbound).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("not bound yet") });
    const torn = await runGuardRedThenGreen(WRITE_IMPL, { ...deps(registry), ports: () => ({ ...fixturePorts(registry), loadGraph: () => null }) });
    expect(torn).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("no TaskGraph") });
    expect(await runGuardRedThenGreen("not json", deps(registry))).toMatchObject({ kind: "passthrough" });
  });

  it("is a known PreToolUse route that does not fail closed", () => {
    expect(KNOWN_HANDLERS["pre-tool-use"]?.has("guard-red-then-green")).toBe(true);
    expect(FAIL_CLOSED_ROUTES.has("pre-tool-use/guard-red-then-green")).toBe(false);
  });
});

describe("guard-red-then-green over a registered attempt", () => {
  const TEST_FILE = "tests/artifact.test.ts";
  let armed: ArmedClaudeImplementation | null = null;
  afterEach(() => {
    armed?.dispose();
    armed = null;
  });

  /** T1 changes `src/artifact.ts` under `tests/artifact.test.ts` and owes I6; its sidecar is published. */
  const arm = async (): Promise<ArmedClaudeImplementation> => armedClaudeImplementation({
    label: "rtg-guard",
    verificationPolicy: { regression: { kind: "required" }, newTests: { kind: "required" } },
    fileList: ["src/artifact.ts", TEST_FILE],
    seed: (graph) => ({ ...withRedThenGreen({ ...graph }, "T1"), verification_manifest: I6_MANIFEST }) as unknown as TaskGraph,
    publishSidecar: true,
  });

  it("refuses the first implementation write, then admits it after a red run of the Task's test file", async () => {
    armed = await arm();
    const registry = inMemorySessionRegistry();
    await registry.markActive(armed.sessionId, armed.agentId);
    await registry.bind(armed.sessionId, IMPLEMENTER_TYPE, armed.agentId);
    const live: GuardRedThenGreenDeps = {
      registry,
      attemptOf: (sessionId, binding) => claudeRedThenGreenAttempt(sessionId, binding, "observe"),
      ports: (ledgers) => productionRedThenGreenFeedbackPorts(COMMANDS, ledgers),
    };
    const write = JSON.stringify({
      session_id: armed.sessionId, agent_id: armed.agentId, tool_name: "Edit", cwd: armed.root,
      tool_input: { file_path: join(armed.root, "src/artifact.ts"), old_string: "1", new_string: "2" },
    });

    const refusal = blocked(await runGuardRedThenGreen(write, live));
    expect(refusal).toContain("src/artifact.ts");
    expect(refusal).toContain(TEST_FILE);

    registry.appendEvidence(armed.sessionId, epochOf(armed.agentId, IMPLEMENTER_TYPE), [{
      kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npx vitest run tests/artifact.test.ts", exit: 1,
      report: report([failing(TEST_FILE)]),
    }]);
    expect(await runGuardRedThenGreen(write, live)).toEqual({ kind: "passthrough" });
  });

  it("names the attempt the sidecar binds, under the recorder's epoch, and nothing for a caller that is no implementation Agent", async () => {
    armed = await arm();
    const binding = { agentId: armed.agentId, agentType: IMPLEMENTER_TYPE, epoch: epochOf(armed.agentId, IMPLEMENTER_TYPE) };
    const expected: ClaudeAttemptResolution = {
      kind: "attempt",
      attempt: { taskGraphPath: armed.statePath, taskId: "T1", ledger: armed.sessionId, epoch: binding.epoch },
    };
    expect(claudeRedThenGreenAttempt(armed.sessionId, binding, "observe")).toEqual(expected);
    expect(claudeRedThenGreenAttempt(armed.sessionId, binding, "ensure")).toEqual(expected);
    const reviewer = agentTypeOf("code-reviewer");
    expect(claudeRedThenGreenAttempt(armed.sessionId, { ...binding, agentType: reviewer, epoch: epochOf(armed.agentId, reviewer) }, "ensure"))
      .toEqual({ kind: "none" });
    expect(claudeRedThenGreenAttempt(armed.sessionId, { ...binding, agentId: agentIdOf("unpublished") }, "observe")).toEqual({ kind: "none" });
  });
});
