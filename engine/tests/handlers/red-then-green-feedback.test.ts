/**
 * The in-flight I6 feedback shell (ADR-0124), over fixture ports: it reads the
 * attempt's Task, duty, classification, root, policy and epoch exactly as
 * settlement does, hands them to the pure decisions, and admits the call,
 * saying why, on every input it cannot read.
 */

import { describe, expect, it } from "vitest";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import {
  guardRedThenGreenWrite,
  observeRedThenGreenContext,
  watchRedThenGreen,
  type RedThenGreenAttempt,
  type RedThenGreenFeedbackPorts,
} from "../../src/handlers/red-then-green-feedback";
import { epochOf } from "../../src/machine";
import type { Evidence } from "../../src/machine/types";
import type { TaskGraph } from "../../src/types";
import { OWED_ERA, i6Graph, requiredTask, waivedTask } from "../fixtures/red-then-green-status-fixtures";
import { IMPL, ROOT, TEST_A, TEST_B, render, renderAll, type Step } from "../fixtures/red-then-green-epochs";
import { IMPLEMENTER_TYPE, agentIdOf, sessionIdOf } from "../fixtures/machine-identities";

const COMMANDS = loomCommandsAt("/loom");
const RUN_TESTS = COMMANDS.runTests([TEST_A, TEST_B]);

const ATTEMPT: RedThenGreenAttempt = Object.freeze({
  taskGraphPath: "/repo/.claude/state/active_task_graph.json",
  taskId: "T1",
  ledger: sessionIdOf("i6-feedback-shell"),
  epoch: epochOf(agentIdOf("i6-feedback-agent"), IMPLEMENTER_TYPE),
});

const owedGraph = (engineRun: boolean): TaskGraph => {
  const graph = i6Graph([requiredTask("T1", OWED_ERA), waivedTask("T2", "existing-tests-sufficient")]);
  return engineRun ? { ...graph, test_evidence: { kind: "engine-run", manifestDigest: "e".repeat(64), adoptedBy: "population" } } : graph;
};

const ports = (epoch: readonly Step[], overrides: Partial<RedThenGreenFeedbackPorts> = {}): RedThenGreenFeedbackPorts => ({
  loadGraph: () => owedGraph(false),
  repositoryRoot: () => ({ ok: true, root: ROOT }),
  readEpoch: () => renderAll(epoch),
  commands: COMMANDS,
  ...overrides,
});

/** An engine-run graph. The epoch steps render agent-command runs, which it does not count, so it is used only where a refusal's run text is checked. */
const ENGINE_RUN = { loadGraph: () => owedGraph(true) };

const pendingImplementationWrite = (epoch: readonly Step[]): readonly Evidence[] => [render("write-impl", epoch.length)];

const throwing = (): never => {
  throw new Error("must not be read");
};

describe("guardRedThenGreenWrite", () => {
  it("refuses the first implementation write before any red, naming the engine test run over the Task's test files", () => {
    const guard = guardRedThenGreenWrite(ATTEMPT, pendingImplementationWrite(["write-test"]), ports(["write-test"], ENGINE_RUN));
    expect(guard.kind).toBe("refuse");
    if (guard.kind !== "refuse") return;
    expect(guard.message).toContain(RUN_TESTS);
    expect(guard.message).toContain(IMPL);
    expect(guard.message).toContain("proof:red-then-green-unproven:red-missing");
  });

  it("names the bare report-writing command in a graph that admits the agent's own runs", () => {
    const guard = guardRedThenGreenWrite(ATTEMPT, pendingImplementationWrite([]), ports([]));
    expect(guard.kind).toBe("refuse");
    if (guard.kind === "refuse") expect(guard.message).toContain("one bare report-writing command");
  });

  it("admits the write once a red is recorded, and every later write", () => {
    expect(guardRedThenGreenWrite(ATTEMPT, pendingImplementationWrite(["red"]), ports(["red"])).kind).toBe("admit");
    expect(guardRedThenGreenWrite(ATTEMPT, pendingImplementationWrite(["write-impl"]), ports(["write-impl"])).kind).toBe("admit");
  });

  it("admits a call with no pending write without reading anything", () => {
    expect(guardRedThenGreenWrite(ATTEMPT, [], ports([], { loadGraph: throwing, readEpoch: throwing })).kind).toBe("admit");
  });

  it("admits a Task that owes no I6", () => {
    expect(guardRedThenGreenWrite({ ...ATTEMPT, taskId: "T2" }, pendingImplementationWrite([]), ports([])).kind).toBe("admit");
  });

  it("stands down, naming why, on every input it cannot read", () => {
    const pending = pendingImplementationWrite([]);
    const cases: ReadonlyArray<readonly [RedThenGreenAttempt, RedThenGreenFeedbackPorts, string]> = [
      [ATTEMPT, ports([], { loadGraph: () => null }), "no TaskGraph"],
      [{ ...ATTEMPT, taskId: "T9" }, ports([]), "names no Task T9"],
      [ATTEMPT, ports([], { repositoryRoot: () => ({ ok: false, reason: "not a repository" }) }), "not a repository"],
      [ATTEMPT, ports([], { readEpoch: () => { throw new Error("ledger torn"); } }), "ledger torn"],
      [ATTEMPT, ports([], { loadGraph: () => { throw new Error("graph corrupt"); } }), "graph corrupt"],
    ];
    for (const [attempt, readPorts, reason] of cases) {
      const guard = guardRedThenGreenWrite(attempt, pending, readPorts);
      expect(guard.kind).toBe("unavailable");
      if (guard.kind === "unavailable") expect(guard.reason).toContain(reason);
    }
  });
});

describe("observeRedThenGreenContext", () => {
  it("classifies the Task as settlement does, under the graph's evidence policy", () => {
    const observed = observeRedThenGreenContext(ATTEMPT, ports([], ENGINE_RUN));
    expect(observed).toMatchObject({
      kind: "owed",
      context: {
        classification: { testFiles: [TEST_A, TEST_B] },
        repositoryRoot: ROOT,
        policy: { kind: "engine-run", repositoryRoot: ROOT },
        run: { kind: "engine-run", command: RUN_TESTS },
      },
    });
  });
});

describe("watchRedThenGreen", () => {
  it("notices a green after the red with no implementation write", () => {
    const watched = watchRedThenGreen(ATTEMPT, ports(["red"]));
    expect(watched.kind).toBe("owed");
    if (watched.kind !== "owed") return;
    const notice = watched.noticeAfter([render("green", 1)]);
    expect(notice).toContain("proof:red-then-green-unproven:implementation-write-missing");
    expect(notice).toContain("one bare report-writing command");
  });

  it("is silent through a legitimate red, write, green", () => {
    const steps: readonly Step[] = ["write-test", "red", "write-impl", "green"];
    steps.forEach((step, index) => {
      const watched = watchRedThenGreen(ATTEMPT, ports(steps.slice(0, index)));
      if (watched.kind !== "owed") throw new Error("expected an owed watch");
      expect(watched.noticeAfter([render(step, index)])).toBeNull();
    });
  });

  it("owes nothing to a Task that owes no I6, and stands down on an unreadable epoch", () => {
    expect(watchRedThenGreen({ ...ATTEMPT, taskId: "T2" }, ports([])).kind).toBe("not-owed");
    expect(watchRedThenGreen(ATTEMPT, ports([], { readEpoch: () => { throw new Error("ledger torn"); } }))).toEqual({
      kind: "unavailable",
      reason: "ledger torn",
    });
  });
});
