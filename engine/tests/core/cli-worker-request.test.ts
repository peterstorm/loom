import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { writeGrantMarker } from "../../src/core/pi-write-grant-marker";
import { CLI_BACKENDS } from "../../src/core/cli-backend";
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
  it("is open to exactly these installed Loom Agents: those that write code, plan without asking the user, review, or answer an issued request", () => {
    for (const backend of CLI_BACKENDS) {
      const open = Object.keys(AGENT_CATALOG).filter((agent) => usualCliRefusal({ agent, tools: installedTools(agent) }, backend) === null);
      expect(open.sort()).toEqual([
        "adr-writer-agent", "arch-designer-agent", "arch-judge-agent", "architecture-tech-lead", "brainstorm-agent", "code-implementer-agent", "code-reviewer", "code-simplifier", "comment-analyzer", "decompose-agent",
        "distill-agent", "frontend-agent", "java-test-agent", "plan-alignment-agent", "pr-test-analyzer", "review-verifier-agent", "security-agent", "security-verifier-agent",
        "silent-failure-hunter", "spec-check-invoker", "ts-test-agent", "type-design-analyzer",
      ]);
    }
  });

  it("says why not, by the work or by the tools", () => {
    expect(usualCliRefusal({ agent: "security-hunter-agent", tools: ["read"] }, "claude")).toBe("it returns only a final answer, and security-hunter-agent must also prove what it read or wrote");
    expect(usualCliRefusal({ agent: "worker", tools: ["read", "write"] }, "agy")).toBe("worker may use write, and only a Loom Agent that is given a permission writes on this backend");
    for (const tools of [READ_ONLY, [...READ_ONLY, "bash"]]) expect(usualCliRefusal({ agent: "scout", tools }, "agy")).toBeNull();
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

  it("is refused when it interviews the user, with a permission too", () => {
    for (const agent of ["specify-agent", "clarify-agent", "architecture-agent", "arch-interviewer-agent"]) {
      const reason = `${agent} asks the user questions, which needs a Pi session`;
      expect(refusalOf(asked(agent))).toBe(reason);
      expect(usualCliRefusal({ agent, tools: installedTools(agent) }, "claude")).toBe(reason);
    }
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
