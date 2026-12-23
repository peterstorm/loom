import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_CATALOG } from "../../src/core/model-profiles";
import { machineToMermaid } from "../../src/machine/mermaid";
import { parseMachine, parseMachineJson } from "../../src/machine/parse-machine";

const valid = {
  agent: "code-implementer-agent",
  enforcedTools: ["Edit", "Write"],
  phases: [
    { id: "read", allowedTools: [], advance: { event: "FileRead", min: 1 } },
    { id: "done", terminal: true, allowedTools: ["Edit", "Write"], requires: [{ event: "TestRunPassed" }] },
  ],
};

describe("parseMachine", () => {
  it("accepts a valid machine and constructs the discriminated variants", () => {
    const result = parseMachine(valid);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.phases).toHaveLength(2);
      const [read, done] = result.value.phases;
      expect(read.terminal).toBe(false);
      if (!read.terminal) expect(read.advance).toEqual({ event: "FileRead", min: 1 });
      expect(done.terminal).toBe(true);
      if (done.terminal) expect(done.requires[0]).toEqual({ event: "TestRunPassed", min: 1 });
    }
  });

  it("defaults requirement min to 1", () => {
    const result = parseMachine(valid);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const read = result.value.phases[0];
      expect(!read.terminal && read.advance.min).toBe(1);
    }
  });

  it("rejects non-object input", () => {
    expect(parseMachine([]).ok).toBe(false);
    expect(parseMachine("x").ok).toBe(false);
    expect(parseMachine(null).ok).toBe(false);
  });

  it("rejects missing/empty agent", () => {
    expect(parseMachine({ ...valid, agent: "" }).ok).toBe(false);
    expect(parseMachine({ ...valid, agent: undefined }).ok).toBe(false);
  });

  it("rejects an agent that is not a bindable agent type (traversal, separators, epoch-reserved chars)", () => {
    // The agent names the machine file and keys epochs — parseAgentType's
    // rules apply at this boundary too.
    for (const bad of ["../evil-agent", "a/b", "a\\b", "a:b", "a b"]) {
      const result = parseMachine({ ...valid, agent: bad });
      expect(result.ok, bad).toBe(false);
      if (!result.ok) expect(result.error).toContain("not a bindable agent type");
    }
  });

  it("rejects empty enforcedTools", () => {
    expect(parseMachine({ ...valid, enforcedTools: [] }).ok).toBe(false);
  });

  it("rejects enforcedTools outside the gate's wired jurisdiction (hooks.json matchers)", () => {
    const result = parseMachine({ ...valid, enforcedTools: ["Edit", "Bash"] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('"Bash"');
      expect(result.error).toContain("only wired for");
    }
  });

  it("rejects fewer than 2 phases", () => {
    expect(parseMachine({ ...valid, phases: [valid.phases[1]] }).ok).toBe(false);
  });

  it("rejects duplicate phase ids", () => {
    const dup = {
      ...valid,
      phases: [
        { id: "read", allowedTools: [], advance: { event: "FileRead" } },
        { id: "read", allowedTools: [], advance: { event: "FileWrite" } },
        valid.phases[1],
      ],
    };
    const result = parseMachine(dup);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("duplicate");
  });

  it("rejects terminal phase that is not last", () => {
    const bad = {
      ...valid,
      phases: [
        { id: "done", terminal: true, allowedTools: [] },
        { id: "read", allowedTools: [], advance: { event: "FileRead" } },
      ],
    };
    expect(parseMachine(bad).ok).toBe(false);
  });

  it("rejects last phase without terminal: true", () => {
    const bad = {
      ...valid,
      phases: [
        { id: "read", allowedTools: [], advance: { event: "FileRead" } },
        { id: "write", allowedTools: [], advance: { event: "FileWrite" } },
      ],
    };
    expect(parseMachine(bad).ok).toBe(false);
  });

  it("rejects non-terminal phase without advance", () => {
    const bad = {
      ...valid,
      phases: [{ id: "read", allowedTools: [] }, valid.phases[1]],
    };
    expect(parseMachine(bad).ok).toBe(false);
  });

  it("rejects terminal phase with advance", () => {
    const bad = {
      ...valid,
      phases: [
        valid.phases[0],
        { id: "done", terminal: true, allowedTools: [], advance: { event: "FileRead" } },
      ],
    };
    expect(parseMachine(bad).ok).toBe(false);
  });

  it("rejects unknown event tokens (no expression language)", () => {
    const bad = {
      ...valid,
      phases: [
        { id: "read", allowedTools: [], advance: { event: "files_read > 0" } },
        valid.phases[1],
      ],
    };
    const result = parseMachine(bad);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("event must be one of");
  });

  it("rejects non-positive min", () => {
    const bad = {
      ...valid,
      phases: [
        { id: "read", allowedTools: [], advance: { event: "FileRead", min: 0 } },
        valid.phases[1],
      ],
    };
    expect(parseMachine(bad).ok).toBe(false);
  });

  it("rejects allowedTools outside enforcedTools jurisdiction", () => {
    const bad = {
      ...valid,
      phases: [
        { id: "read", allowedTools: ["Bash"], advance: { event: "FileRead" } },
        valid.phases[1],
      ],
    };
    const result = parseMachine(bad);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not in enforcedTools");
  });

  it("rejects requires on non-terminal phases", () => {
    const bad = {
      ...valid,
      phases: [
        { id: "read", allowedTools: [], advance: { event: "FileRead" }, requires: [{ event: "TestRun" }] },
        valid.phases[1],
      ],
    };
    expect(parseMachine(bad).ok).toBe(false);
  });

  it("rejects invalid JSON text", () => {
    expect(parseMachineJson("{nope").ok).toBe(false);
  });
});

describe("shipped machine definitions", () => {
  it("code-implementer-agent.machine.json parses and matches its agent", () => {
    const path = join(__dirname, "../../../machines/code-implementer-agent.machine.json");
    const result = parseMachineJson(readFileSync(path, "utf-8"));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.agent).toBe("code-implementer-agent");
      // R1 is real: the first phase must not allow any file-modifying tool
      expect(result.value.phases[0].allowedTools).toEqual([]);
      expect(result.value.enforcedTools).toEqual(expect.arrayContaining(["Edit", "Write", "MultiEdit"]));
    }
  });

  // The shipped set, pinned by value: a machine file opts its agent type into
  // gating, so adding or dropping one is a reviewed change, and a file whose
  // name and `agent` disagree would never bind (loadMachine reads by type).
  it("ships exactly the known machines, each parsing and naming the agent of its file", () => {
    const directory = join(__dirname, "../../../machines");
    const shipped = readdirSync(directory).filter((name) => name.endsWith(".machine.json")).sort();
    expect(shipped).toEqual([
      "code-implementer-agent.machine.json",
      "distill-agent.machine.json",
      "frontend-agent.machine.json",
      "java-test-agent.machine.json",
      "security-agent.machine.json",
      "security-hunter-agent.machine.json",
      "ts-test-agent.machine.json",
    ]);
    for (const file of shipped) {
      const result = parseMachineJson(readFileSync(join(directory, file), "utf-8"));
      expect(result, file).toMatchObject({ ok: true, value: { agent: file.replace(/\.machine\.json$/, "") } });
      if (result.ok) expect(AGENT_CATALOG, file).toHaveProperty(result.value.agent);
    }
  });

  // machines/README.md documents every shipped machine under a heading named
  // for its agent, with the diagram machineToMermaid derives from the file.
  it("documents each shipped machine in machines/README.md with its generated diagram", () => {
    const directory = join(__dirname, "../../../machines");
    const readme = readFileSync(join(directory, "README.md"), "utf-8");
    for (const file of readdirSync(directory).filter((name) => name.endsWith(".machine.json"))) {
      const result = parseMachineJson(readFileSync(join(directory, file), "utf-8"));
      if (!result.ok) throw new Error(`${file}: ${result.error}`);
      expect(readme, file).toContain(`\n## ${result.value.agent}\n`);
      expect(readme, file).toContain(machineToMermaid(result.value));
    }
  });
});
