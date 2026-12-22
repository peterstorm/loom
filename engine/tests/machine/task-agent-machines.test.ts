/**
 * Every Agent that writes code or tests for a Task ships a Guarded Skill
 * Machine. On Claude Code the machine binding is what gives an Agent its
 * evidence epoch: SubagentStart binds one only for an agent type with a
 * machine, and the recorder credits no fact to an unbound caller. Without one
 * the Agent's test runs and writes leave no ledger fact, so a Task that owes
 * red-then-green fails whatever the Agent did, and its retry fails the same way.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SHIPPED_MACHINE_PIN_SET, SHIPPED_MACHINES_DIR } from "../../src/config";
import { agentsOfKind } from "../../src/core/agent-catalog-projections";
import { DECISION_RECORD_AGENT, DISTILL_AGENT } from "../../src/core/model-profiles";
import { foldEvidence, isTerminal, isToolAllowed } from "../../src/machine/advance";
import { parseMachineJson } from "../../src/machine/parse-machine";
import { AGENT_COMMAND_ORIGIN, GATE_WIRED_TOOLS, type Evidence } from "../../src/machine/types";
import { agentTypeOf } from "../fixtures/machine-identities";
import { reportSummary } from "./report-summary";

const machineOf = (agent: string) => {
  const parsed = parseMachineJson(readFileSync(join(SHIPPED_MACHINES_DIR, `${agent}.machine.json`), "utf-8"));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

/** Every implementation Agent but the ADR writer, whose Tasks write one document and run no test. */
const evidenceOwingAgents = agentsOfKind("impl").filter((agent) => agent !== DECISION_RECORD_AGENT);
/** The Agents an authored Task names. The Distill Task's agent has its own order: green baseline first. */
const authoredTaskAgents = evidenceOwingAgents.filter((agent) => agent !== DISTILL_AGENT);

const read: Evidence = { kind: "FileRead", path: "/repo/src/a.ts" };
const write: Evidence = { kind: "FileWrite", path: "/repo/src/a.ts", via: "tool" };
const pass: Evidence = {
  kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npx vitest run", exit: 0, report: reportSummary(4, 0),
};

describe("every Agent whose Task owes test evidence is bound to an epoch", () => {
  it.each(evidenceOwingAgents)("%s ships a pinned machine", (agent) => {
    expect(SHIPPED_MACHINE_PIN_SET.has(agentTypeOf(agent))).toBe(true);
    expect(machineOf(agent).agent).toBe(agent);
  });
});

describe("authored Task Agents share one order: read, write, pass", () => {
  it.each(authoredTaskAgents)("%s runs the code implementer's phases", (agent) => {
    expect({ ...machineOf(agent), agent: "" }).toEqual({ ...machineOf("code-implementer-agent"), agent: "" });
  });

  it.each(authoredTaskAgents)("%s may write once it has read a file, and completes on a passing run", (agent) => {
    const machine = machineOf(agent);
    const allowed = (events: readonly Evidence[]): readonly string[] =>
      GATE_WIRED_TOOLS.filter((tool) => isToolAllowed(machine, foldEvidence(machine, events), tool));
    expect(allowed([])).toEqual([]);
    expect(allowed([read])).toEqual([...GATE_WIRED_TOOLS]);
    expect(isTerminal(machine, foldEvidence(machine, [read, write]))).toBe(false);
    expect(isTerminal(machine, foldEvidence(machine, [read, write, pass]))).toBe(true);
  });
});
