/**
 * The in-flight order feedback shell (ADR-0124), over fixture ports: the one
 * sequence both harnesses run (pending writes, then the attempt, then the
 * shared decision of the order the Task owes, I6 or a refactor reopening's
 * green baseline, ADR-0151), the one watch, and the one contract for a call
 * it cannot judge: a `stand-down` naming why, never a throw and never a
 * silent admit. It reads the attempt's Task, duty, files, root, policy and
 * epoch exactly as settlement does.
 */

import { attemptRootAt } from "../fixtures/attempt-code-root";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudePendingToolCall } from "../../src/core/harness-tool-call";
import { ENGINE_LAUNCHER_ROOT_VARIABLE } from "../../src/core/engine-store";
import type { ImplementationBinding } from "../../src/core/implementation-binding";
import { enteredLoomCommands } from "../../src/utils/loom-package-root";
import {
  NO_ORDER_ATTEMPT,
  claudeCallerOrderAttempt,
  claudeOrderAttempt,
  claudeOrderFeedbackPorts,
  guardCallOrder,
  observeOwedOrder,
  orderStandDown,
  watchCallOrder,
  type ClaudeAttemptPorts,
  type OrderAttempt,
  type OrderAttemptResolution,
  type OrderFeedbackPorts,
  type OrderFeedbackSource,
} from "../../src/handlers/write-order-feedback";
import { epochOf, type SessionRegistry } from "../../src/machine";
import type { MachineBinding } from "../../src/machine/evidence";
import type { Evidence } from "../../src/machine/types";
import type { Task, TaskGraph } from "../../src/types";
import { derivePendingTaskProof } from "../../src/core/proof-obligations";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { REQUIRED_VERIFICATION_POLICY } from "../../src/core/verification-policy";
import { taskFixture } from "../fixtures/task-lifecycle";
import { declaredDeletionRoots } from "../fixtures/declared-deletion-roots";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { IMPLEMENTER_TYPE, agentIdOf, agentTypeOf, sessionIdOf } from "../fixtures/machine-identities";
import { FIXTURE, IMPL, ROOT, TEST_A, TEST_B, render, renderAll, type Step } from "../fixtures/red-then-green-epochs";
import { OWED_ERA, base, i6Graph, requiredTask, waivedTask } from "../fixtures/red-then-green-status-fixtures";
import { inMemorySessionRegistry } from "../machine/fake-session-registry";

const COMMANDS = loomCommandsAt("/loom");
const RUN_TESTS = COMMANDS.runTests([TEST_A, TEST_B]);

const ATTEMPT: OrderAttempt = Object.freeze({
  taskGraphPath: "/repo/.claude/state/active_task_graph.json",
  taskId: "T1",
  ledger: sessionIdOf("i6-feedback-shell"),
  epoch: epochOf(agentIdOf("i6-feedback-agent"), IMPLEMENTER_TYPE),
});

const owedGraph = (engineRun: boolean): TaskGraph => {
  const graph = i6Graph([requiredTask("T1", OWED_ERA), waivedTask("T2", "existing-tests-sufficient")]);
  return engineRun ? { ...graph, test_evidence: { kind: "engine-run", manifestDigest: "e".repeat(64), adoptedBy: "population" } } : graph;
};

const ports = (epoch: readonly Step[], overrides: Partial<OrderFeedbackPorts> = {}): OrderFeedbackPorts => ({
  loadGraph: () => owedGraph(false),
  attemptRoot: () => ({ ok: true, root: attemptRootAt(ROOT) }),
  readEpoch: () => renderAll(epoch),
  commands: COMMANDS,
  ...overrides,
});

/** An engine-run graph. The epoch steps render agent-command runs, which it does not count, so it is used only where a refusal's run text is checked. */
const ENGINE_RUN = { loadGraph: () => owedGraph(true) };

const throwing = (): never => {
  throw new Error("must not be read");
};

/** A source naming `resolution` over `readPorts`. */
const source = (
  readPorts: OrderFeedbackPorts,
  resolution: OrderAttemptResolution = { kind: "attempt", attempt: ATTEMPT },
): OrderFeedbackSource => ({ attempt: () => resolution, ports: () => readPorts });

const WRITE_IMPL = claudePendingToolCall("Write", { file_path: IMPL, content: "x" }, ROOT);
const SHELL_WRITE_IMPL = claudePendingToolCall("Bash", { command: `printf x > ${IMPL}` }, ROOT);
const RUN = claudePendingToolCall("Bash", { command: "npx vitest run" }, ROOT);

describe("guardCallOrder: pending writes, then the attempt, then the decision", () => {
  it("refuses the first implementation write before any red, by file tool or shell write, naming the engine run", () => {
    for (const call of [WRITE_IMPL, SHELL_WRITE_IMPL]) {
      const verdict = guardCallOrder(call, source(ports(["write-test"], ENGINE_RUN)));
      expect(verdict.kind).toBe("refuse");
      if (verdict.kind !== "refuse") return;
      expect(verdict.message).toContain(RUN_TESTS);
      expect(verdict.message).toContain(IMPL);
      expect(verdict.message).toContain("proof:red-then-green-unproven:red-missing");
    }
  });

  it("names the bare report-writing command in a graph that admits the agent's own runs", () => {
    const verdict = guardCallOrder(WRITE_IMPL, source(ports([])));
    expect(verdict.kind).toBe("refuse");
    if (verdict.kind === "refuse") expect(verdict.message).toContain("one bare report-writing command");
  });

  it("admits the write once a red is recorded, and every later write", () => {
    expect(guardCallOrder(WRITE_IMPL, source(ports(["red"])))).toEqual({ kind: "admit" });
    expect(guardCallOrder(WRITE_IMPL, source(ports(["write-impl"])))).toEqual({ kind: "admit" });
  });

  it("admits a call with no pending write without resolving an attempt or reading anything", () => {
    expect(guardCallOrder(RUN, { attempt: throwing, ports: throwing })).toEqual({ kind: "admit" });
  });

  it("admits a caller with no attempt, and a Task that owes no I6", () => {
    expect(guardCallOrder(WRITE_IMPL, { attempt: () => NO_ORDER_ATTEMPT, ports: throwing })).toEqual({ kind: "admit" });
    expect(guardCallOrder(WRITE_IMPL, source(ports([]), { kind: "attempt", attempt: { ...ATTEMPT, taskId: "T2" } })))
      .toEqual({ kind: "admit" });
  });

  it("stands down, naming why, on every input it cannot read and every fault", () => {
    const cases: ReadonlyArray<readonly [OrderFeedbackSource, string]> = [
      [source(ports([]), orderStandDown("not bound yet")), "not bound yet"],
      [source(ports([], { loadGraph: () => null })), "no TaskGraph"],
      [source(ports([]), { kind: "attempt", attempt: { ...ATTEMPT, taskId: "T9" } }), "names no Task T9"],
      [source(ports([], { loadGraph: () => ({ ...owedGraph(false), verification_manifest: preI6DefaultVerificationManifest() }) })), "freezes no test-file classification"],
      [source(ports([], { attemptRoot: () => ({ ok: false, reason: "not a repository" }) })), "not a repository"],
      [source(ports([], { readEpoch: () => { throw new Error("ledger torn"); } })), "ledger torn"],
      [source(ports([], { loadGraph: () => { throw new Error("graph corrupt"); } })), "graph corrupt"],
      [{ attempt: () => { throw new Error("roster unreadable"); }, ports: () => ports([]) }, "roster unreadable"],
      [{ attempt: () => ({ kind: "attempt", attempt: ATTEMPT }), ports: () => { throw new Error("no package root"); } }, "no package root"],
    ];
    for (const [readSource, reason] of cases) {
      expect(guardCallOrder(WRITE_IMPL, readSource)).toEqual({ kind: "stand-down", reason: expect.stringContaining(reason) });
    }
  });

  it("stands down when the launcher named no usable package: a refusal would print another package's run-tests command", () => {
    const unusable = enteredLoomCommands({ [ENGINE_LAUNCHER_ROOT_VARIABLE]: "plugins/loom" });
    const entered: OrderFeedbackSource = {
      attempt: () => ({ kind: "attempt", attempt: ATTEMPT }),
      ports: () => claudeOrderFeedbackPorts(unusable, inMemorySessionRegistry()),
    };
    const reason = 'no Loom command can be named to the Agent: the Loom package root "plugins/loom" must be an absolute path';
    expect(guardCallOrder(WRITE_IMPL, entered)).toEqual({ kind: "stand-down", reason });
    expect(watchCallOrder("Bash", entered)).toEqual({ kind: "stand-down", reason });
  });

  it("reads through the entered package's commands when the launcher named one", () => {
    const read = claudeOrderFeedbackPorts({ ok: true, value: COMMANDS }, inMemorySessionRegistry());
    expect("kind" in read ? read : read.commands).toBe(COMMANDS);
  });
});

describe("observeOwedOrder", () => {
  it("classifies the Task as settlement does, holding the run its graph's policy counts", () => {
    expect(observeOwedOrder(ATTEMPT, ports([], ENGINE_RUN))).toMatchObject({
      kind: "red-then-green-owed",
      context: {
        classification: { testFiles: [TEST_A, TEST_B] },
        repositoryRoot: ROOT,
        trustedRun: { policy: { kind: "engine-run", repositoryRoot: ROOT }, command: RUN_TESTS },
      },
    });
    expect(observeOwedOrder(ATTEMPT, ports([]))).toMatchObject({
      kind: "red-then-green-owed",
      context: { trustedRun: { policy: { kind: "agent-command" } } },
    });
  });
});

describe("watchCallOrder: read before the append, judged after it", () => {
  it("notices a green after the red with no implementation write", () => {
    const watched = watchCallOrder("Bash", source(ports(["red"])));
    expect(watched.kind).toBe("watching");
    if (watched.kind !== "watching") return;
    const outcome = watched.noticeAfter([render("green", 1)]);
    expect(outcome).toEqual({ kind: "notice", text: expect.stringContaining("proof:red-then-green-unproven:implementation-write-missing") });
    expect(outcome).toEqual({ kind: "notice", text: expect.stringContaining("one bare report-writing command") });
  });

  it("is silent through a legitimate red, write, green", () => {
    const steps: readonly Step[] = ["write-test", "red", "write-impl", "green"];
    steps.forEach((step, index) => {
      const watched = watchCallOrder("Write", source(ports(steps.slice(0, index))));
      if (watched.kind !== "watching") throw new Error("expected a watch");
      expect(watched.noticeAfter([render(step, index)])).toEqual({ kind: "none" });
    });
  });

  it("watches only a tool that can mint a FileWrite or a TestRun, reading nothing for another", () => {
    expect(watchCallOrder("Read", { attempt: throwing, ports: throwing })).toEqual({ kind: "none" });
    expect(watchCallOrder("Other", { attempt: throwing, ports: throwing })).toEqual({ kind: "none" });
  });

  it("owes nothing to a Task that owes no I6, and stands down with the reason before and after the append", () => {
    expect(watchCallOrder("Bash", source(ports([]), { kind: "attempt", attempt: { ...ATTEMPT, taskId: "T2" } })))
      .toEqual({ kind: "none" });
    expect(watchCallOrder("Bash", source(ports([], { readEpoch: () => { throw new Error("ledger torn"); } }))))
      .toEqual({ kind: "stand-down", reason: "ledger torn" });
    const watched = watchCallOrder("Bash", source(ports(["red"])));
    if (watched.kind !== "watching") throw new Error("expected a watch");
    const torn = new Proxy([], { get: () => { throw new Error("minted facts unreadable"); } }) as unknown as readonly Evidence[];
    expect(watched.noticeAfter(torn)).toEqual({ kind: "stand-down", reason: "minted facts unreadable" });
  });
});

// ─── Claude Code attempt resolution ───────────────────────────────────────

const session = sessionIdOf("i6-claude-attempt");
const agent = agentIdOf("i6-claude-implementer");
const BINDING: MachineBinding = { agentId: agent, agentType: IMPLEMENTER_TYPE, epoch: epochOf(agent, IMPLEMENTER_TYPE) };
const MISSING = { kind: "authority-unavailable", failure: { kind: "missing-sidecar", message: "no sidecar" } } as const;

const claudePorts = (ensure: ImplementationBinding | null): ClaudeAttemptPorts => ({
  observeSidecar: () => MISSING,
  ensureBinding: () => ensure,
});

describe("claudeOrderAttempt", () => {
  it("names no attempt for an Agent of another type, without reading its sidecar", () => {
    const reviewer = agentTypeOf("code-reviewer");
    expect(claudeOrderAttempt(session, { ...BINDING, agentType: reviewer }, "ensure", { observeSidecar: throwing, ensureBinding: throwing }))
      .toEqual({ kind: "none" });
  });

  it("observe: no sidecar is no attempt, and binds nothing", () => {
    expect(claudeOrderAttempt(session, BINDING, "observe", { observeSidecar: () => MISSING, ensureBinding: throwing })).toEqual({ kind: "none" });
  });

  it("ensure with no sidecar: a roster that lists no implementation role stands down, saying so", () => {
    expect(claudeOrderAttempt(session, BINDING, "ensure", claudePorts(null)))
      .toEqual({ kind: "stand-down", reason: expect.stringContaining("lists it in no implementation role") });
  });

  it("ensure with no sidecar: a binding that does not land stands down with its reason", () => {
    for (const outcome of [{ kind: "pending", reason: "transcript not written yet" }, { kind: "refused", reason: "graph moved" }] as const) {
      expect(claudeOrderAttempt(session, BINDING, "ensure", claudePorts(outcome)))
        .toEqual({ kind: "stand-down", reason: expect.stringContaining(outcome.reason) });
    }
  });

  it("a sidecar that cannot be read stands down with its failure, in either mode, binding nothing", () => {
    const corrupt = () => ({ kind: "authority-unavailable", failure: { kind: "malformed-sidecar", message: "sidecar is not JSON" } } as const);
    for (const mode of ["observe", "ensure"] as const) {
      expect(claudeOrderAttempt(session, BINDING, mode, { observeSidecar: corrupt, ensureBinding: throwing }))
        .toEqual({ kind: "stand-down", reason: "sidecar is not JSON" });
    }
  });
});

describe("claudeCallerOrderAttempt: the recorder's attribution", () => {
  const boundRegistry = async (): Promise<SessionRegistry> => {
    const registry = inMemorySessionRegistry();
    await registry.markActive(session, agent);
    await registry.bind(session, IMPLEMENTER_TYPE, agent);
    return registry;
  };

  it("an ungated session owes nothing, and says nothing", () => {
    expect(claudeCallerOrderAttempt(session, agent, inMemorySessionRegistry(), claudePorts(null))).toEqual({ kind: "none" });
  });

  it("an unparseable session id stands down, naming it", () => {
    for (const raw of ["../escape", undefined, 7]) {
      expect(claudeCallerOrderAttempt(raw, agent, inMemorySessionRegistry(), claudePorts(null)))
        .toEqual({ kind: "stand-down", reason: expect.stringContaining("invalid session id") });
    }
  });

  it("a call the recorder would credit to no binding stands down with the recorder's own reason", async () => {
    const registry = await boundRegistry();
    expect(claudeCallerOrderAttempt(session, "someone-else", registry, claudePorts(null)))
      .toEqual({ kind: "stand-down", reason: expect.stringContaining("has no machine binding line") });
    expect(claudeCallerOrderAttempt(session, "../bad", registry, claudePorts(null)))
      .toEqual({ kind: "stand-down", reason: expect.stringContaining("reserved or path-unsafe") });
  });

  it("the caller's own binding, or the sole one, resolves its attempt through the ensure path", async () => {
    const registry = await boundRegistry();
    for (const caller of [agent, undefined]) {
      expect(claudeCallerOrderAttempt(session, caller, registry, claudePorts(null)))
        .toEqual({ kind: "stand-down", reason: expect.stringContaining("lists it in no implementation role") });
    }
  });
});

describe("a refactor reopening owes its green baseline in flight (ADR-0151)", () => {
  /** T3 under a refactor scope over the epoch vocabulary's files: green before the first write to IMPL or FIXTURE. */
  const refactorTask = (): Task => taskFixture({
    ...base("T3", 1, [IMPL, TEST_A, FIXTURE, TEST_B]),
    proof: derivePendingTaskProof({
      verificationPolicy: REQUIRED_VERIFICATION_POLICY,
      declaredArtifacts: [IMPL, TEST_A, FIXTURE, TEST_B],
      proofScope: { kind: "refactor", implementationFiles: [IMPL, FIXTURE], testFiles: [TEST_A, TEST_B], reopening: 0 },
      redThenGreen: OWED_ERA,
    }),
  });
  const refactorGraph = (engineRun: boolean): TaskGraph => {
    const graph = owedGraph(engineRun);
    return { ...graph, tasks: [...graph.tasks, refactorTask()] };
  };
  const T3: OrderFeedbackSource["attempt"] = () => ({ kind: "attempt", attempt: { ...ATTEMPT, taskId: "T3" } });
  const refactorSource = (epoch: readonly Step[], engineRun = false): OrderFeedbackSource =>
    ({ attempt: T3, ports: () => ports(epoch, { loadGraph: () => refactorGraph(engineRun) }) });

  it("reads the scope's own files, root and the run its graph's policy counts", () => {
    expect(observeOwedOrder({ ...ATTEMPT, taskId: "T3" }, ports([], { loadGraph: () => refactorGraph(true) }))).toMatchObject({
      kind: "green-baseline-owed",
      context: {
        files: { testFiles: [TEST_A, TEST_B], implementationFiles: [IMPL, FIXTURE] },
        repositoryRoot: ROOT,
        trustedRun: { policy: { kind: "engine-run" }, command: RUN_TESTS },
      },
    });
  });

  it("refuses the first implementation write before a green, by file tool or shell write, naming the engine run and the failure", () => {
    for (const call of [WRITE_IMPL, SHELL_WRITE_IMPL]) {
      const verdict = guardCallOrder(call, refactorSource(["write-test", "red"], true));
      expect(verdict.kind).toBe("refuse");
      if (verdict.kind !== "refuse") return;
      expect(verdict.message).toContain("Loom refactor reopening (green baseline, ADR-0151)");
      expect(verdict.message).toContain("proof:green-baseline-unproven:green-missing");
      expect(verdict.message).toContain(RUN_TESTS);
    }
  });

  it("admits the write once a green is recorded, every later write, and a test-file write before it", () => {
    expect(guardCallOrder(WRITE_IMPL, refactorSource(["green"]))).toEqual({ kind: "admit" });
    expect(guardCallOrder(WRITE_IMPL, refactorSource(["green", "write-impl"]))).toEqual({ kind: "admit" });
    expect(guardCallOrder(claudePendingToolCall("Write", { file_path: TEST_A, content: "x" }, ROOT), refactorSource([])))
      .toEqual({ kind: "admit" });
  });

  it("notices the write that broke the order where the refusal could not run, and is silent through green, write, green", () => {
    const broken = watchCallOrder("Bash", refactorSource(["write-test"]));
    if (broken.kind !== "watching") throw new Error("expected a watch");
    expect(broken.noticeAfter([render("shell-write-impl", 1)]))
      .toEqual({ kind: "notice", text: expect.stringContaining("proof:green-baseline-unproven:green-missing") });
    const steps: readonly Step[] = ["green", "write-impl", "green"];
    steps.forEach((step, index) => {
      const watched = watchCallOrder("Write", refactorSource(steps.slice(0, index)));
      if (watched.kind !== "watching") throw new Error("expected a watch");
      expect(watched.noticeAfter([render(step, index)])).toEqual({ kind: "none" });
    });
  });

  it("stands down, naming why, when the root cannot be resolved", () => {
    const unrooted: OrderFeedbackSource = {
      attempt: T3,
      ports: () => ports([], { loadGraph: () => refactorGraph(false), attemptRoot: () => ({ ok: false, reason: "not a repository" }) }),
    };
    expect(guardCallOrder(WRITE_IMPL, unrooted)).toEqual({ kind: "stand-down", reason: expect.stringContaining("not a repository") });
  });
});

describe("observeOwedOrder over Declared Deletions (loom#340, ADR-0134)", () => {
  const roots = declaredDeletionRoots("loom-i6-feedback-deleted-");
  /** The owed graph with T1 declaring TEST_B deleted. */
  const deletingGraph = (): TaskGraph => {
    const graph = owedGraph(true);
    return { ...graph, tasks: graph.tasks.map((task) => task.id === "T1" ? { ...task, deleted_files: [TEST_B] } : task) };
  };
  const observeAt = (root: string) =>
    observeOwedOrder(ATTEMPT, ports([], { loadGraph: deletingGraph, attemptRoot: () => ({ ok: true, root: attemptRootAt(root) }) }));

  it("leaves a gone deletion out of the run it holds, as settlement does", () => {
    expect(observeAt(roots.holding([TEST_A]))).toMatchObject({
      kind: "red-then-green-owed",
      context: { classification: { testFiles: [TEST_A], deletedTestFiles: [TEST_B] }, trustedRun: { command: COMMANDS.runTests([TEST_A]) } },
    });
  });

  it("keeps a declared deletion still on disk a test file the green owes", () => {
    expect(observeAt(roots.holding([TEST_A, TEST_B]))).toMatchObject({
      kind: "red-then-green-owed", context: { classification: { testFiles: [TEST_A, TEST_B], deletedTestFiles: [] } },
    });
  });

  it.skipIf(process.getuid?.() === 0)("stands down, naming the path, when the deletion cannot be observed", () => {
    const root = roots.holding([TEST_A]);
    expect(roots.whileUnreadable(dirname(join(root, TEST_B)), () => observeAt(root)))
      .toEqual({ kind: "stand-down", reason: expect.stringContaining(`Declared Deletion ${TEST_B} could not be observed`) });
  });
});
