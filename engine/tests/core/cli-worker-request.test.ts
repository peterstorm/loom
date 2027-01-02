import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { writeGrantMarker } from "../../src/core/pi-write-grant-marker";
import type { CliMachine } from "../../src/core/backend-availability";
import { CLI_BACKENDS } from "../../src/core/cli-backend";
import { READER_NEEDS_NODE, SEARCH_NEEDS_NODE } from "../../src/core/cli-machine";
import { cliRequestOf, usualCliRefusal, type CliPlace, type CliTask } from "../../src/core/cli-worker-request";
import { AGENT_CATALOG } from "../../src/core/model-profiles";
import { REFUTATION_VERDICT_SCHEMA_V1 } from "../../src/core/review-panel";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "../../src/core/security-verification";
import { expectedPiAgentDefinition } from "../../src/utils/render-pi-agent";

const DIGEST = "b".repeat(64);
const ISSUED = `LOOM_REQUEST_ID: request:${"a".repeat(64)}\nLOOM_CONTEXT_DIGEST: ${DIGEST}\nLOOM_CONTEXT_PATH: /run/contexts/${DIGEST}.json\n`;
const READ_ONLY = ["read", "grep", "find", "ls"];
const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** The tools Pi is given for an Agent, read from the definition Loom installs. */
const installedTools = (agent: string): readonly string[] | null => {
  const line = /^tools: *(.*)$/m.exec(expectedPiAgentDefinition(agent, packageRoot))?.[1];
  return line === undefined || line === "" ? null : line.split(",").map((tool) => tool.trim());
};

const READY_MACHINE: CliMachine = Object.freeze({ node: true, bun: true, agyCustomizations: Object.freeze({ ok: true, value: Object.freeze([]) }) });
const machine = (over: Partial<CliMachine> = {}): CliMachine => Object.freeze({ ...READY_MACHINE, ...over });
const judge = (task: Partial<CliTask>, place: CliPlace | null = null) => cliRequestOf({ agent: "scout", tools: READ_ONLY, task: "Look around.", ...task }, place);
const refusalOf = (task: Partial<CliTask>, place: CliPlace | null = null): string | null => {
  const request = judge(task, place);
  return request.kind === "refused" ? request.reason : null;
};

describe("a task with no issued request", () => {
  it("can be done when every tool of its Agent only reads", () => {
    expect(judge({})).toEqual({ kind: "plain" });
    expect(judge({ tools: ["Read", "LS"] })).toEqual({ kind: "plain" });
  });

  it("is judged call by call when the Agent runs commands too, wherever it is to work", () => {
    for (const place of [null, { backend: "agy", cwd: "/repo" }, { backend: "claude", cwd: "/repo/.pi/worktrees/agent-1" }] as const)
      expect(judge({ tools: ["read", "Bash"] }, place)).toEqual({ kind: "judged", work: "read" });
  });

  it("is refused when the Agent may do more, or names no tools and so has them all", () => {
    expect(refusalOf({ tools: ["read", "bash", "edit"] })).toBe("scout may use edit, and only a Loom Agent that is given a permission writes on this backend");
    for (const tools of [null, []]) expect(refusalOf({ tools })).toBe("scout may use every tool, and only a Loom Agent that is given a permission writes on this backend");
  });

  it("is open to exactly the installed Loom Agents that have no tool to write with", () => {
    const kindOf = (agent: string) => judge({ agent, tools: installedTools(agent) }).kind;
    const all = Object.keys(AGENT_CATALOG);
    expect(all.filter((agent) => kindOf(agent) === "plain").sort()).toEqual(["arch-judge-agent", "decompose-agent", "review-verifier-agent", "security-critic-agent"]);
    expect(all.filter((agent) => kindOf(agent) === "judged").sort()).toEqual([
      "architecture-tech-lead", "code-reviewer", "code-simplifier", "comment-analyzer", "pr-test-analyzer", "security-hunter-agent", "security-verifier-agent",
      "silent-failure-hunter", "spec-check-invoker", "type-design-analyzer",
    ]);
  });

  it("is refused for an implementer, whatever tools it names", () => {
    expect(refusalOf({ agent: "code-implementer-agent" })).toContain("writes code");
  });
});

describe("what a backend can usually do for an Agent", () => {
  it("is open to exactly these installed Loom Agents: those that write code, plan, review, or answer an issued request", () => {
    for (const backend of CLI_BACKENDS) {
      const open = Object.keys(AGENT_CATALOG).filter((agent) => usualCliRefusal({ agent, tools: installedTools(agent) }, backend, READY_MACHINE) === null);
      expect(open.sort()).toEqual([
        "adr-writer-agent", "arch-designer-agent", "arch-interviewer-agent", "arch-judge-agent", "architecture-agent", "architecture-tech-lead", "brainstorm-agent", "clarify-agent", "code-implementer-agent", "code-reviewer", "code-simplifier", "comment-analyzer", "decompose-agent",
        "distill-agent", "frontend-agent", "java-test-agent", "plan-alignment-agent", "pr-test-analyzer", "review-verifier-agent", "security-agent", "security-critic-agent", "security-hunter-agent", "security-verifier-agent",
        "silent-failure-hunter", "spec-check-invoker", "specify-agent", "ts-test-agent", "type-design-analyzer",
      ]);
    }
  });

  it("judges a security audit's hunter and critic by their tools, as the tasks the parent gives them are", () => {
    for (const agent of ["security-hunter-agent", "security-critic-agent"]) {
      for (const tools of [READ_ONLY, [...READ_ONLY, "bash"], ["read", "write"]]) {
        const request = cliRequestOf({ agent, tools, task: "Judge this run." }, { backend: "claude", cwd: "/repo" });
        expect(usualCliRefusal({ agent, tools }, "claude", READY_MACHINE)).toBe(request.kind === "refused" ? request.reason : null);
      }
    }
  });

  it("judges an Agent whose work is issued as its issued request is", () => {
    for (const agent of ["code-reviewer", "spec-check-invoker", "review-verifier-agent", "security-verifier-agent", "arch-judge-agent"]) {
      for (const tools of [READ_ONLY, [...READ_ONLY, "bash"], ["read", "bash", "write"]])
        expect(usualCliRefusal({ agent, tools }, "claude", READY_MACHINE)).toBe(refusalOf({ agent, tools, task: ISSUED }));
    }
    expect(usualCliRefusal({ agent: "code-reviewer", tools: READ_ONLY }, "claude", READY_MACHINE)).toBe("code-reviewer must prove what it read, and may run no command that would");
  });

  it("says why not, by the tools", () => {
    expect(usualCliRefusal({ agent: "security-hunter-agent", tools: ["read", "write"] }, "claude", READY_MACHINE)).toBe("security-hunter-agent may use write, and only a Loom Agent that is given a permission writes on this backend");
    expect(usualCliRefusal({ agent: "worker", tools: ["read", "write"] }, "agy", READY_MACHINE)).toBe("worker may use write, and only a Loom Agent that is given a permission writes on this backend");
    for (const tools of [READ_ONLY, [...READ_ONLY, "bash"]]) expect(usualCliRefusal({ agent: "scout", tools }, "agy", READY_MACHINE)).toBeNull();
  });

  it("checks machine obstacles for the work each role runs, after role eligibility", () => {
    const noNode = machine({ node: false });
    const noBun = machine({ bun: false });
    const withMcp = machine({ agyCustomizations: Object.freeze({ ok: true, value: Object.freeze(["~/.gemini/config/mcp_config.json"]) }) });
    // Plain readers and issued answer roles run unjudged ("answer"): on agy they need node, never bun.
    for (const agent of [
      { agent: "scout", tools: READ_ONLY },
      { agent: "review-verifier-agent", tools: READ_ONLY },
      { agent: "arch-judge-agent", tools: READ_ONLY },
    ]) {
      expect(usualCliRefusal(agent, "agy", noNode)).toBe(READER_NEEDS_NODE);
      expect(usualCliRefusal(agent, "agy", noBun)).toBeNull();
      expect(usualCliRefusal(agent, "claude", noNode)).toBeNull();
      expect(usualCliRefusal(agent, "claude", noBun)).toBeNull();
    }
    // Command-capable judged roles need bun on either backend and do not need node on agy.
    for (const agent of [
      { agent: "scout", tools: [...READ_ONLY, "bash"] },
      { agent: "code-reviewer", tools: [...READ_ONLY, "bash"] },
      { agent: "brainstorm-agent", tools: installedTools("brainstorm-agent") },
      { agent: "code-implementer-agent", tools: installedTools("code-implementer-agent") },
    ]) {
      expect(usualCliRefusal(agent, "agy", noNode)).toBeNull();
      expect(usualCliRefusal(agent, "agy", noBun)).toContain("needs bun");
      expect(usualCliRefusal(agent, "claude", noBun)).toContain("needs bun");
    }
    // Document authors without commands need both bun (for judging) and node (for Loom's search MCP on agy).
    const aligner = { agent: "plan-alignment-agent", tools: installedTools("plan-alignment-agent") };
    expect(usualCliRefusal(aligner, "agy", noNode)).toBe(SEARCH_NEEDS_NODE);
    expect(usualCliRefusal(aligner, "agy", noBun)).toContain("needs bun");
    expect(usualCliRefusal(aligner, "claude", noNode)).toBeNull();
    expect(usualCliRefusal(aligner, "claude", noBun)).toContain("needs bun");
    // Role refusal takes precedence over machine obstacles.
    const brokenMachine = machine({ node: false, bun: false, agyCustomizations: withMcp.agyCustomizations });
    expect(usualCliRefusal({ agent: "worker", tools: ["read", "write"] }, "agy", brokenMachine)).toContain("may use write");
    expect(usualCliRefusal({ agent: "code-reviewer", tools: READ_ONLY }, "agy", brokenMachine)).toBe("code-reviewer must prove what it read, and may run no command that would");
    expect(usualCliRefusal({ agent: "scout", tools: READ_ONLY }, "agy", withMcp)).toContain("your own global customizations");
  });
});

describe("an Agent that writes a document", () => {
  const GRANTED = `Write it down.\n${writeGrantMarker("a".repeat(64))}`;
  const asked = (agent: string, task = GRANTED) => ({ agent, tools: installedTools(agent), task });
  const PLACES = [null, { backend: "agy", cwd: "/repo" }, { backend: "claude", cwd: "/repo/.pi/worktrees/agent-1" }] as const;

  it("runs on either program wherever it is to work, with commands only if its own definition has them", () => {
    for (const place of PLACES) {
      expect(judge(asked("brainstorm-agent"), place)).toEqual({ kind: "judged", work: "document" });
      expect(judge({ ...asked("arch-designer-agent"), agent: "loom:arch-designer-agent" }, place)).toEqual({ kind: "judged", work: "document" });
      expect(judge(asked("plan-alignment-agent"), place)).toEqual({ kind: "judged", work: "document-from-files" });
    }
  });

  it("is refused without a permission in its task, which is what confines it", () => {
    for (const agent of ["brainstorm-agent", "arch-designer-agent", "plan-alignment-agent"])
      expect(refusalOf(asked(agent, "Write it down."))).toBe(`${agent} writes a document, and this task holds no permission of a Loom run to write one`);
  });

  describe("that interviews the user first", () => {
    const INTERVIEWERS = ["specify-agent", "clarify-agent", "architecture-agent", "arch-interviewer-agent"];

    it("runs on either program where a question reaches the user, and nowhere else", () => {
      for (const agent of INTERVIEWERS) for (const backend of CLI_BACKENDS) {
        expect(judge(asked(agent), { backend, cwd: "/repo", hasUser: true })).toEqual({ kind: "judged", work: "interview" });
        for (const place of [null, { backend, cwd: "/repo" }, { backend, cwd: "/repo", hasUser: false }])
          expect(refusalOf(asked(agent), place)).toBe(`${agent} asks the user questions, and only loom_interactive_subagent can put them to the user`);
      }
    });

    it("needs its permission there too", () => {
      expect(refusalOf(asked("specify-agent", "Ask."), { backend: "claude", cwd: "/repo", hasUser: true })).toContain("holds no permission of a Loom run");
    });

    it("gets no commands its definition does not give it, so without them it is refused", () => {
      const reason = "specify-agent asks the user questions but may run no commands, which no work on this backend is for";
      expect(refusalOf({ ...asked("specify-agent"), tools: ["read", "write"] }, { backend: "agy", cwd: "/repo", hasUser: true })).toBe(reason);
      expect(usualCliRefusal({ agent: "specify-agent", tools: ["read", "write"] }, "agy", READY_MACHINE)).toBe(reason);
    });
  });

  it("gains nothing from a user it does not ask", () => {
    expect(judge(asked("brainstorm-agent"), { backend: "claude", cwd: "/repo", hasUser: true })).toEqual({ kind: "judged", work: "document" });
  });
});

describe("an implementer", () => {
  const WORKTREE = "/repo/.pi/worktrees/agent-1";
  const implementers = Object.entries(AGENT_CATALOG).filter(([, { kind }]) => kind.kind === "impl").map(([agent]) => agent);

  it("runs on either program in its attempt's own worktree, and nowhere else", () => {
    expect(implementers).toContain("code-implementer-agent");
    for (const agent of implementers) {
      const task = { agent, tools: installedTools(agent) };
      for (const backend of CLI_BACKENDS) {
        expect(judge(task, { backend, cwd: WORKTREE })).toEqual({ kind: "judged", work: "implement" });
        expect(refusalOf(task, { backend, cwd: "/repo" })).toContain(`${backend} does only in an attempt's own worktree`);
      }
      expect(refusalOf(task)).toContain("needs a Pi child");
    }
  });

  it("gains no other Agent anything: a worktree changes the answer for implementers alone", () => {
    for (const agent of Object.keys(AGENT_CATALOG).filter((name) => !implementers.includes(name)))
      for (const backend of ["agy", "claude"] as const) expect(judge({ agent, tools: installedTools(agent) }, { backend, cwd: WORKTREE })).toEqual(judge({ agent, tools: installedTools(agent) }));
    expect(refusalOf({ agent: "worker", tools: ["read", "edit"] }, { backend: "claude", cwd: WORKTREE })).toContain("may use edit");
  });
});

describe("an issued request", () => {
  it("can be done by the roles whose answer settles it, held to that answer's schema", () => {
    expect(judge({ agent: "review-verifier-agent", task: ISSUED })).toMatchObject({ kind: "issued", answerSchema: REFUTATION_VERDICT_SCHEMA_V1 });
    // Its Bash only reads the packet, which the worker is given as files.
    expect(judge({ agent: "security-verifier-agent", tools: ["read", "bash"], task: ISSUED }))
      .toMatchObject({ kind: "issued", identity: { contextDigest: DIGEST }, answerSchema: VERIFICATION_RESULT_JSON_SCHEMA });
  });

  it("is judged call by call for a reviewer, since its answer alone does not settle it", () => {
    expect(judge({ agent: "code-reviewer", tools: ["bash", "read"], task: ISSUED })).toEqual({ kind: "judged", work: "read" });
    expect(judge({ agent: "loom:spec-check-invoker", tools: ["bash"], task: ISSUED })).toEqual({ kind: "judged", work: "read" });
  });

  it("is refused for every other role, for an emission, for a reviewer that may write or run nothing and for a broken identity", () => {
    expect(refusalOf({ agent: "security-hunter-agent", tools: ["bash"], task: ISSUED })).toContain("security-hunter-agent must also prove what it read");
    expect(refusalOf({ agent: "scout", task: ISSUED })).toContain("scout must also prove");
    expect(refusalOf({ agent: "code-reviewer", tools: ["bash", "edit"], task: ISSUED })).toContain("may use edit");
    // It gets no command it was not given, and without one nothing shows what it read.
    expect(refusalOf({ agent: "code-reviewer", tools: ["read"], task: ISSUED })).toBe("code-reviewer must prove what it read, and may run no command that would");
    expect(refusalOf({ agent: "code-reviewer", tools: ["bash"], task: `${ISSUED}LOOM_EMISSION_DESCRIPTOR: broken\n` })).toBe("this request is answered through a Pi tool");
    expect(refusalOf({ agent: "review-verifier-agent", task: `${ISSUED}LOOM_EMISSION_DESCRIPTOR: broken\n` })).toBe("this request is answered through a Pi tool");
    expect(refusalOf({ agent: "review-verifier-agent", task: ISSUED.split("\n")[0]! })).toContain("incomplete or contradictory");
  });
});

it("reads the installed definitions, so the list above cannot pass on empty input", () => {
  expect(installedTools("security-verifier-agent")).toContain("bash");
  expect(readFileSync(`${packageRoot}/agents/arch-judge-agent.md`, "utf8")).toContain("tools");
});
