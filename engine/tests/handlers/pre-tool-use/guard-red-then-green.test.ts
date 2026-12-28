/**
 * PreToolUse `guard-red-then-green` (ADR-0124) on Claude Code: the handler
 * translates the shared shell's verdict (a refusal blocks; a stand-down
 * passes the call through with a `systemMessage` naming why), over the
 * caller's attempt by the recorder's own attribution.
 *
 * The last block runs it end to end over a real registered attempt: a
 * committed repository, a TaskGraph whose T1 owes I6, the implementation
 * sidecar (published up front, or bound by the guard itself on the Agent's
 * first write), and the ledger the recorder writes.
 */

import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FAIL_CLOSED_ROUTES, KNOWN_HANDLERS } from "../../../src/handler-routes";
import { runGuardRedThenGreen, type GuardRedThenGreenDeps } from "../../../src/handlers/pre-tool-use/guard-red-then-green";
import {
  PRODUCTION_CLAUDE_ATTEMPT_PORTS,
  claudeCallerOrderAttempt,
  claudeOrderAttempt,
  productionOrderFeedbackPorts,
  orderStandDown,
  type ClaudeAttemptPorts,
  type OrderAttempt,
  type OrderAttemptResolution,
  type OrderFeedbackPorts,
} from "../../../src/handlers/write-order-feedback";
import { publishImplementationAttemptSidecar } from "../../../src/implementation-attempt-sidecar";
import { SUBAGENT_DIR } from "../../../src/config";
import type { FrozenVerificationManifest } from "../../../src/core/verification-manifest";
import { epochOf, fsSessionRegistry, type SessionRegistry } from "../../../src/machine";
import { frozenDocument } from "../../fixtures/manifest-documents";
import { AGENT_COMMAND_ORIGIN } from "../../../src/machine/types";
import type { HookResult, TaskGraph } from "../../../src/types";
import { armedClaudeImplementation, type ArmedClaudeImplementation } from "../../fixtures/claude-implementation-attempt";
import { loomCommandsAt } from "../../fixtures/loom-package-root";
import { IMPLEMENTER_TYPE, agentIdOf, agentTypeOf, sessionIdOf } from "../../fixtures/machine-identities";
import { withRedThenGreen } from "../../fixtures/red-then-green-proof";
import { IMPL, ROOT, TEST_A, renderAll, type Step } from "../../fixtures/red-then-green-epochs";
import { I6_MANIFEST, OWED_ERA, failing, i6Graph, report, requiredTask } from "../../fixtures/red-then-green-status-fixtures";
import { inMemorySessionRegistry } from "../../machine/fake-session-registry";

const COMMANDS = loomCommandsAt("/loom");

const session = sessionIdOf("guard-red-then-green");
const agent = agentIdOf("guard-rtg-implementer");
const ATTEMPT: OrderAttempt = {
  taskGraphPath: "/repo/.claude/state/active_task_graph.json",
  taskId: "T1",
  ledger: session,
  epoch: epochOf(agent, IMPLEMENTER_TYPE),
};

const GRAPH = i6Graph([requiredTask("T1", OWED_ERA)]);

/** Ports over the fixture graph and the registry's own ledger. */
const fixturePorts = (registry: SessionRegistry): OrderFeedbackPorts => ({
  ...productionOrderFeedbackPorts(COMMANDS, registry),
  loadGraph: () => GRAPH,
  attemptRoot: () => ({ ok: true, root: attemptRootAt(ROOT) }),
});

async function boundRegistry(steps: readonly Step[] = []): Promise<SessionRegistry> {
  const registry = inMemorySessionRegistry();
  await registry.markActive(session, agent);
  await registry.bind(session, IMPLEMENTER_TYPE, agent);
  if (steps.length > 0) registry.appendEvidence(session, ATTEMPT.epoch, renderAll(steps));
  return registry;
}

const deps = (registry: SessionRegistry, attempt: OrderAttemptResolution = { kind: "attempt", attempt: ATTEMPT }): GuardRedThenGreenDeps => ({
  attemptOf: () => attempt,
  ports: () => fixturePorts(registry),
});

/** The production resolution over `registry`, its sidecar read through `claudePorts`. */
const attributed = (registry: SessionRegistry, claudePorts: ClaudeAttemptPorts): GuardRedThenGreenDeps => ({
  attemptOf: (rawSessionId, rawAgentId) => claudeCallerOrderAttempt(rawSessionId, rawAgentId, registry, claudePorts),
  ports: () => fixturePorts(registry),
});

const NO_SIDECAR: ClaudeAttemptPorts = {
  observeSidecar: () => ({ kind: "authority-unavailable", failure: { kind: "missing-sidecar", message: "no sidecar" } }),
  ensureBinding: () => null,
};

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
    expect(blocked(runGuardRedThenGreen(WRITE_IMPL, deps(registry)))).toContain("proof:red-then-green-unproven:red-missing");
    expect(blocked(runGuardRedThenGreen(SHELL_WRITE_IMPL, deps(registry)))).toContain(IMPL);
  });

  it("admits the write after a recorded red, and a write to a test file at any time", async () => {
    expect(runGuardRedThenGreen(WRITE_IMPL, deps(await boundRegistry(["red"])))).toEqual({ kind: "passthrough" });
    expect(runGuardRedThenGreen(payload("Edit", { file_path: join(ROOT, TEST_A) }), deps(await boundRegistry())))
      .toEqual({ kind: "passthrough" });
  });

  it("a call with no write target never resolves an attempt", async () => {
    const registry = await boundRegistry();
    const unreachable = (): OrderAttemptResolution => { throw new Error("must not resolve"); };
    expect(runGuardRedThenGreen(payload("Bash", { command: "npx vitest run" }), { ...deps(registry), attemptOf: unreachable }))
      .toEqual({ kind: "passthrough" });
  });

  it("admits silently an ungated session, and a caller that is no implementation Agent", async () => {
    expect(runGuardRedThenGreen(WRITE_IMPL, attributed(inMemorySessionRegistry(), NO_SIDECAR))).toEqual({ kind: "passthrough" });
    const reviewer = agentIdOf("guard-rtg-reviewer");
    const registry = inMemorySessionRegistry();
    await registry.markActive(session, reviewer);
    await registry.bind(session, agentTypeOf("code-reviewer"), reviewer);
    expect(runGuardRedThenGreen(payload("Write", { file_path: IMPL }, { agent_id: reviewer }), attributed(registry, NO_SIDECAR)))
      .toEqual({ kind: "passthrough" });
  });

  it("says why it admits a write it could not attribute, or whose session id does not parse", async () => {
    const registry = await boundRegistry();
    const unbound = runGuardRedThenGreen(payload("Write", { file_path: IMPL }, { agent_id: "someone-else" }), attributed(registry, NO_SIDECAR));
    expect(unbound).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("has no machine binding line") });
    const badSession = runGuardRedThenGreen(payload("Write", { file_path: IMPL }, { session_id: "../escape" }), attributed(registry, NO_SIDECAR));
    expect(badSession).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("invalid session id") });
  });

  it("fails open with the reason when it cannot judge", async () => {
    const registry = await boundRegistry();
    expect(runGuardRedThenGreen(WRITE_IMPL, deps(registry, orderStandDown("not bound yet"))))
      .toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("not bound yet") });
    const torn = runGuardRedThenGreen(WRITE_IMPL, { ...deps(registry), ports: () => ({ ...fixturePorts(registry), loadGraph: () => null }) });
    expect(torn).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("no TaskGraph") });
    expect(runGuardRedThenGreen("not json", deps(registry))).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("malformed hook input") });
  });

  it("is a known PreToolUse route that does not fail closed", () => {
    expect(KNOWN_HANDLERS["pre-tool-use"]?.has("guard-red-then-green")).toBe(true);
    expect(FAIL_CLOSED_ROUTES.has("pre-tool-use/guard-red-then-green")).toBe(false);
  });
});

describe("guard-red-then-green over a registered attempt", () => {
  const TEST_FILE = "tests/artifact.test.ts";
  let armed: ArmedClaudeImplementation | null = null;
  const disarm = (): void => {
    if (armed === null) return;
    rmSync(join(SUBAGENT_DIR, `${armed.sessionId}.active`), { force: true });
    armed.dispose();
    armed = null;
  };
  afterEach(disarm);

  /** T1 changes `src/artifact.ts` under `tests/artifact.test.ts` and owes I6. */
  const arm = async (publishSidecar: boolean, manifest: FrozenVerificationManifest = I6_MANIFEST): Promise<ArmedClaudeImplementation> => armedClaudeImplementation({
    label: "rtg-guard",
    verificationPolicy: { regression: { kind: "required" }, newTests: { kind: "required" } },
    fileList: ["src/artifact.ts", TEST_FILE],
    seed: (graph) => ({ ...withRedThenGreen({ ...graph }, "T1"), verification_manifest: manifest }) as unknown as TaskGraph,
    publishSidecar,
  });

  /** The attempt's first implementation write, as its hook payload. */
  const firstWrite = (attempt: ArmedClaudeImplementation): string => JSON.stringify({
    session_id: attempt.sessionId, agent_id: attempt.agentId, tool_name: "Edit", cwd: attempt.root,
    tool_input: { file_path: join(attempt.root, "src/artifact.ts"), old_string: "1", new_string: "2" },
  });

  const bindingOf = (attempt: ArmedClaudeImplementation) =>
    ({ agentId: attempt.agentId, agentType: IMPLEMENTER_TYPE, epoch: epochOf(attempt.agentId, IMPLEMENTER_TYPE) });
  const expectedAttempt = (attempt: ArmedClaudeImplementation): OrderAttemptResolution => ({
    kind: "attempt",
    attempt: { taskGraphPath: attempt.statePath, taskId: "T1", ledger: attempt.sessionId, epoch: bindingOf(attempt).epoch },
  });

  it("refuses the first implementation write, then admits it after a red run of the Task's test file", async () => {
    armed = await arm(true);
    const registry = inMemorySessionRegistry();
    await registry.markActive(armed.sessionId, armed.agentId);
    await registry.bind(armed.sessionId, IMPLEMENTER_TYPE, armed.agentId);
    const live: GuardRedThenGreenDeps = {
      attemptOf: (rawSessionId, rawAgentId) => claudeCallerOrderAttempt(rawSessionId, rawAgentId, registry),
      ports: () => productionOrderFeedbackPorts(COMMANDS, registry),
    };
    const write = firstWrite(armed);

    const refusal = blocked(runGuardRedThenGreen(write, live));
    expect(refusal).toContain("src/artifact.ts");
    expect(refusal).toContain(TEST_FILE);

    registry.appendEvidence(armed.sessionId, bindingOf(armed).epoch, [{
      kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npx vitest run tests/artifact.test.ts", exit: 1,
      report: report([failing(TEST_FILE)]),
    }]);
    expect(runGuardRedThenGreen(write, live)).toEqual({ kind: "passthrough" });
  });

  it("as the hook runs it, judges an attempt that is ready, and stands down on the reason of one whose worktree is not", async () => {
    const asHook = async (manifest?: FrozenVerificationManifest): Promise<HookResult> => {
      const attempt = await arm(true, manifest);
      armed = attempt;
      writeFileSync(join(SUBAGENT_DIR, `${attempt.sessionId}.active`), `${attempt.agentId}\t${IMPLEMENTER_TYPE}\n`);
      await fsSessionRegistry.bind(attempt.sessionId, IMPLEMENTER_TYPE, attempt.agentId);
      return runGuardRedThenGreen(firstWrite(attempt));
    };
    expect(blocked(await asHook())).toContain("proof:red-then-green-unproven:red-missing");
    disarm();
    expect(await asHook(frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] } })))
      .toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("the worktree of its attempt is not ready") });
  });

  it("names the attempt the published sidecar binds, under the recorder's epoch, in either mode", async () => {
    armed = await arm(true);
    const binding = bindingOf(armed);
    expect(claudeOrderAttempt(armed.sessionId, binding, "observe")).toEqual(expectedAttempt(armed));
    expect(claudeOrderAttempt(armed.sessionId, binding, "ensure")).toEqual(expectedAttempt(armed));
    expect(claudeOrderAttempt(armed.sessionId, { ...binding, agentId: agentIdOf("unpublished") }, "observe")).toEqual({ kind: "none" });
  });

  it("ensure with no sidecar yet binds the Agent, then names the attempt it published", async () => {
    armed = await arm(false);
    const attempt = armed;
    expect(claudeOrderAttempt(attempt.sessionId, bindingOf(attempt), "observe")).toEqual({ kind: "none" });
    const binding: ClaudeAttemptPorts = {
      ...PRODUCTION_CLAUDE_ATTEMPT_PORTS,
      ensureBinding: (sessionId, agentId) => {
        publishImplementationAttemptSidecar({ sessionId, agentId, taskGraphPath: attempt.statePath, authority: attempt.authority });
        return { kind: "bound", authority: attempt.authority };
      },
    };
    expect(claudeOrderAttempt(attempt.sessionId, bindingOf(attempt), "ensure", binding)).toEqual(expectedAttempt(attempt));
  });

  it("ensure with no sidecar for an Agent the session roster does not list stands down, saying so", async () => {
    armed = await arm(false);
    expect(claudeOrderAttempt(armed.sessionId, bindingOf(armed), "ensure"))
      .toEqual({ kind: "stand-down", reason: expect.stringContaining("lists it in no implementation role") });
  });
});
