import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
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

  it("is refused when the Agent may do more, or names no tools and so has them all", () => {
    expect(refusalOf({ tools: ["read", "bash", "edit"] })).toBe("scout may use bash, edit, and this backend only reads");
    for (const tools of [null, []]) expect(refusalOf({ tools })).toBe("scout may use every tool, and this backend only reads");
  });

  it("is open to exactly these installed Loom Agents", () => {
    const open = Object.keys(AGENT_CATALOG).filter((agent) => refusalOf({ agent, tools: installedTools(agent) }) === null);
    expect(open.sort()).toEqual(["arch-judge-agent", "decompose-agent", "review-verifier-agent", "security-critic-agent"]);
  });

  it("is refused for an Agent whose settlement reads what it wrote, whatever tools it names", () => {
    expect(refusalOf({ agent: "code-implementer-agent" })).toContain("writes code");
    expect(refusalOf({ agent: "loom:architecture-agent" })).toContain("writes its phase's document");
  });
});

describe("what a backend can usually do for an Agent", () => {
  it("is open to exactly these installed Loom Agents: those that write code, plan by reading alone, or answer an issued request", () => {
    for (const backend of CLI_BACKENDS) {
      const open = Object.keys(AGENT_CATALOG).filter((agent) => usualCliRefusal({ agent, tools: installedTools(agent) }, backend) === null);
      expect(open.sort()).toEqual([
        "adr-writer-agent", "code-implementer-agent", "decompose-agent", "distill-agent", "frontend-agent", "java-test-agent",
        "review-verifier-agent", "security-agent", "security-verifier-agent", "ts-test-agent",
      ]);
    }
  });

  it("says why not, by the work or by the tools", () => {
    expect(usualCliRefusal({ agent: "code-reviewer", tools: ["read"] }, "claude")).toBe("it returns only a final answer, and code-reviewer must also prove what it read or wrote");
    expect(usualCliRefusal({ agent: "scout", tools: ["read", "bash"] }, "agy")).toBe("scout may use bash, and this backend only reads");
    expect(usualCliRefusal({ agent: "planner", tools: READ_ONLY }, "agy")).toBeNull();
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
        expect(judge(task, { backend, cwd: WORKTREE })).toEqual({ kind: "implementer", backend });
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

  it("is refused for every other role, for an emission and for a broken identity", () => {
    expect(refusalOf({ agent: "code-reviewer", task: ISSUED })).toContain("code-reviewer must also prove what it read");
    expect(refusalOf({ agent: "scout", task: ISSUED })).toContain("scout must also prove");
    expect(refusalOf({ agent: "review-verifier-agent", task: `${ISSUED}LOOM_EMISSION_DESCRIPTOR: broken\n` })).toBe("this request is answered through a Pi tool");
    expect(refusalOf({ agent: "review-verifier-agent", task: ISSUED.split("\n")[0]! })).toContain("incomplete or contradictory");
  });
});

it("reads the installed definitions, so the list above cannot pass on empty input", () => {
  expect(installedTools("security-verifier-agent")).toContain("bash");
  expect(readFileSync(`${packageRoot}/agents/arch-judge-agent.md`, "utf8")).toContain("tools");
});
